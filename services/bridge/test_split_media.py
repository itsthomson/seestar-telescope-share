"""Network-free projection checks for native media isolation."""
import json
from pathlib import Path
import unittest
import supervisor


class SplitMediaSupervisorTests(unittest.TestCase):
    def test_cloud_flag_is_private_and_gateway_hint_is_derived(self):
        for value in ("true", "false", "yes", ""):
            env = {"SEESTAR_EMAIL": "synthetic@example.invalid", "SEESTAR_PASSWORD": "synthetic",
                   "TELESCOPE_TRANSPORT": "cloud", "TELESCOPE_CLOUD_SPLIT_MEDIA": value,
                   "NATIVE_MEDIA_ISOLATED": "true"}
            components = supervisor.Components(env, Path("/unused/identity"), Path("/unused/adapter.toml"))
            transport, adapter = components.launch_arguments()
            self.assertEqual(transport[2].get("TELESCOPE_CLOUD_SPLIT_MEDIA"), "true" if value == "true" else None)
            self.assertNotIn("TELESCOPE_CLOUD_SPLIT_MEDIA", adapter[2])
            self.assertNotIn("NATIVE_MEDIA_ISOLATED", adapter[2])
            gateway = supervisor.gateway_environment(env)
            self.assertNotIn("TELESCOPE_CLOUD_SPLIT_MEDIA", gateway)
            self.assertNotIn("SEESTAR_PASSWORD", gateway)
            self.assertEqual(gateway.get("NATIVE_MEDIA_ISOLATED", "false"), "true" if value == "true" else "false")

    def test_wireguard_or_missing_cloud_flag_cannot_claim_isolation(self):
        for env in ({}, {"NATIVE_MEDIA_ISOLATED": "true"},
                    {"TELESCOPE_TRANSPORT": "starfront-wireguard", "TELESCOPE_CLOUD_SPLIT_MEDIA": "true",
                     "NATIVE_MEDIA_ISOLATED": "true"}):
            self.assertNotIn("NATIVE_MEDIA_ISOLATED", supervisor.gateway_environment(env))

    def test_media_lifecycle_diagnostics_keep_fixed_fields_only(self):
        for event in ("media_session_started", "media_session_closed"):
            raw = {"msg": event, "password": "synthetic-private", "target": "synthetic-private",
                   "transport_group": "synthetic-private"}
            self.assertEqual(supervisor.transport_record(json.dumps(raw).encode()), {"kind": event})

