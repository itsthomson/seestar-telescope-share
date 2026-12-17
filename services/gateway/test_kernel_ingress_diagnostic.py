"""Synthetic kernel statistics only; no telescope or network access."""
from io import BytesIO
import json
import unittest
from unittest.mock import patch

import test_readonly_diagnostic
from gateway import (KERNEL_INGRESS_FIELDS, MAX_KERNEL_COUNTER, MAX_KERNEL_DELTA, MAX_KERNEL_SNMP_BYTES,
                     kernel_ingress_delta, parse_kernel_ingress_counters, read_kernel_ingress_counters)


def snmp(value=0):
    lines = []
    for protocol in ("Ip", "Udp"):
        fields = [name for section, name, _ in KERNEL_INGRESS_FIELDS if section == protocol]
        lines.extend((protocol + ": " + " ".join(fields), protocol + ": " + " ".join([str(value)] * len(fields))))
    # A valid unrelated row may contain a signed value, e.g. TCP MaxConn=-1.
    return ("\n".join(lines) + "\nTcp: MaxConn\nTcp: -1\n").encode()


class KernelIngressParserTests(unittest.TestCase):
    def test_selects_only_fixed_ip_udp_fields_and_full_uint64_values(self):
        expected = {name: MAX_KERNEL_COUNTER for _, _, name in KERNEL_INGRESS_FIELDS}
        self.assertEqual(parse_kernel_ingress_counters(snmp(MAX_KERNEL_COUNTER)), expected)
        raw = snmp(7).replace(b"Ip: InDiscards", b"Ip: Forwarding InDiscards").replace(b"Ip: 7 ", b"Ip: 1 7 ")
        self.assertEqual(parse_kernel_ingress_counters(raw), {name: 7 for name in expected})

    def test_missing_duplicate_mismatched_or_malformed_rows_are_unavailable(self):
        valid = snmp(3)
        for raw in (b"", None, valid.decode(), valid.replace(b"Udp:", b"UDP:"),
                    valid + b"Udp: InDatagrams\nUdp: 1\n", valid.replace(b"Ip: 3 ", b"Ip: 3 3 "),
                    valid.replace(b"InErrors", b"InDatagrams"), valid.replace(b"InCsumErrors", b"MissingCounter"),
                    valid.replace(b"ReasmOKs", b"MissingCounter"), valid.replace(b"Udp: 3 ", b"Udp: -1 "),
                    valid.replace(b"Udp: 3 ", b"Udp: +1 "), valid.replace(b"Udp: 3 ", b"Udp: 1.5 "),
                    valid.replace(b"Udp: 3 ", b"Udp: not-a-number "), valid + b"\xff",
                    valid.replace(b"Udp: 3 ", b"Udp: " + str(MAX_KERNEL_COUNTER + 1).encode() + b" "),
                    valid.replace(b"Udp: 3 ", b"Udp: " + b"9" * 100 + b" ")):
            with self.subTest(raw_type=type(raw).__name__, length=len(raw) if raw is not None else 0):
                self.assertIsNone(parse_kernel_ingress_counters(raw))

    def test_parser_and_reader_enforce_64_kib_cap_without_unbounded_read(self):
        valid = snmp()
        bounded = valid + b" " * (MAX_KERNEL_SNMP_BYTES - len(valid))
        self.assertIsNotNone(parse_kernel_ingress_counters(bounded))
        self.assertIsNone(parse_kernel_ingress_counters(bounded + b" "))
        sizes = []
        class BoundedSource(BytesIO):
            def read(self, size=-1):
                sizes.append(size)
                return super().read(size)
        source = BoundedSource(bounded + b" ")
        with patch("gateway.open", return_value=source, create=True) as opened:
            self.assertIsNone(read_kernel_ingress_counters())
        opened.assert_called_once_with("/proc/net/snmp", "rb")
        self.assertEqual(sizes, [MAX_KERNEL_SNMP_BYTES + 1])
        with patch("gateway.open", side_effect=PermissionError("private-error-address"), create=True):
            self.assertIsNone(read_kernel_ingress_counters())

    def test_deltas_saturate_and_decrease_or_missing_snapshots_never_fabricate_zero(self):
        before = parse_kernel_ingress_counters(snmp(10))
        after = parse_kernel_ingress_counters(snmp(MAX_KERNEL_COUNTER))
        summary = kernel_ingress_delta(before, after)
        self.assertEqual(summary, {"scope": "network_namespace_aggregate_unattributed", "status": "available",
                                   "deltas": {name: MAX_KERNEL_DELTA for _, _, name in KERNEL_INGRESS_FIELDS}})
        self.assertEqual(kernel_ingress_delta(before, before)["deltas"], {name: 0 for name in before})
        after = {**before, "udpInErrors": 9}
        self.assertEqual(kernel_ingress_delta(before, after), {"scope": summary["scope"], "status": "reset"})
        for invalid in (None, {}, {**before, "udpInErrors": True}, {**before, "udpInErrors": -1},
                        {**before, "udpInErrors": MAX_KERNEL_COUNTER + 1}, {**before, "private-field": 7}):
            for first, second in ((invalid, before), (before, invalid)):
                self.assertEqual(kernel_ingress_delta(first, second), {"scope": summary["scope"], "status": "unavailable"})


class KernelIngressIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.fixture = test_readonly_diagnostic.ReadonlyDiagnosticTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.tearDown)

    def test_timeout_samples_around_single_claimed_getter_and_never_replays_or_exposes_raw_values(self):
        controller = self.fixture.controller()
        events, snapshots = [], iter((snmp(900_000_000), snmp(900_000_003)))

        def source(path, mode):
            self.assertEqual((path, mode), ("/proc/net/snmp", "rb"))
            events.append("kernel")
            return BytesIO(next(snapshots))

        def getter(method, **_):
            self.assertEqual(self.fixture.journal.readonly_diagnostic(self.fixture.identifier)["state"], "claimed")
            events.append(method)
            raise TimeoutError(self.fixture.private)

        controller.reader.method.side_effect = getter
        with patch("gateway.open", side_effect=source, create=True) as opened:
            output = self.fixture.execute(controller)
            self.assertEqual(events, ["kernel", "get_albums", "kernel"])
            self.fixture.execute(controller)
            restarted = self.fixture.controller()
            self.fixture.execute(restarted)
        self.assertEqual(opened.call_count, 2)
        restarted.reader.method.assert_not_called()
        summary = json.loads(output)
        self.assertEqual((summary["outcome"], summary["postProbe"]), ("timeout", "not_sent"))
        self.assertEqual(summary["kernelIngress"]["status"], "available")
        self.assertEqual(set(summary["kernelIngress"]["deltas"].values()), {3})
        for private in (self.fixture.private, self.fixture.identifier, self.fixture.epoch, "900000000", "/proc/net/snmp"):
            self.assertNotIn(private, output)

    def test_statistics_failures_leave_native_success_and_single_heartbeat_unchanged(self):
        controller = self.fixture.controller()
        events = []
        def unavailable(*_):
            events.append("kernel")
            raise RuntimeError(self.fixture.private)
        def native(method, **_):
            events.append(method)
            return {"code": 0, "result": "server connected!" if method == "test_connection" else {}}
        controller.reader.method.side_effect = native
        with patch("gateway.open", side_effect=unavailable, create=True) as opened:
            output = self.fixture.execute(controller)
        summary = json.loads(output)
        self.assertEqual(opened.call_count, 2)
        self.assertEqual((summary["outcome"], summary["postProbe"]), ("native_ok", "native_ok"))
        self.assertEqual(summary["kernelIngress"], {"scope": "network_namespace_aggregate_unattributed", "status": "unavailable"})
        self.assertEqual([call.args[0] for call in controller.reader.method.call_args_list], ["get_albums", "test_connection"])
        self.assertEqual(events, ["kernel", "get_albums", "kernel", "test_connection"])
        self.assertNotIn(self.fixture.private, output)

    def test_default_off_or_precondition_failure_never_reads_kernel_counters(self):
        for controller in (self.fixture.controller(identifier=None), self.fixture.controller(live_enabled=True)):
            with patch("gateway.open", create=True) as opened:
                self.fixture.execute(controller)
            opened.assert_not_called()
            controller.reader.method.assert_not_called()


if __name__ == "__main__":
    unittest.main()
