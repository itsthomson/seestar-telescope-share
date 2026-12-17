# Build from the repository root: docker build -f services/bridge/Dockerfile .
FROM golang:1.27@sha256:fe517acaa580cc7915457080f850c37e618b3c1e750f98b58fc6429b605147a1 AS wormhole
ARG WORMHOLE_REVISION=5f781a4788a975788bf0405f3e32ca3157f1efb3
WORKDIR /src
RUN git init && git remote add origin https://github.com/zmerlynn/seestar-wormhole.git && \
    git fetch --depth 1 origin "$WORMHOLE_REVISION" && git checkout --detach FETCH_HEAD && \
    test "$(git rev-parse HEAD)" = "$WORMHOLE_REVISION"
COPY services/cloud-transport/iotc-write-deadline.patch services/cloud-transport/transport-progress.patch services/cloud-transport/udp-receive-failure.patch services/cloud-transport/dtls-progress.patch services/cloud-transport/rdt-single-ack.patch services/cloud-transport/tcp-only.patch services/cloud-transport/udp-relay-only.patch services/cloud-transport/tcp-start-port.patch services/cloud-transport/udp-socket-progress.patch /tmp/cloud-transport/
COPY services/cloud-transport/iotc_write.go services/cloud-transport/iotc_write_test.go services/cloud-transport/iotc_udp.go services/cloud-transport/iotc_udp_test.go services/cloud-transport/iotc_udp_progress.go services/cloud-transport/iotc_udp_progress_test.go internal/edge/iotcedge/
COPY services/cloud-transport/rdt_progress.go services/cloud-transport/rdt_progress_test.go services/cloud-transport/rdt_single_ack_test.go internal/rdt/
COPY services/cloud-transport/transport_progress.go services/cloud-transport/transport_progress_test.go services/cloud-transport/tcp_start_port.go services/cloud-transport/tcp_start_port_config_test.go internal/proxy/
COPY services/cloud-transport/dtls_progress.go services/cloud-transport/dtls_progress_test.go internal/edge/
COPY services/cloud-transport/dtls-receive-burst.patch /tmp/cloud-transport/
COPY services/cloud-transport/dtls_receive_edge_test.go internal/edge/
COPY services/cloud-transport/dtls_receive.go services/cloud-transport/dtls_receive_test.go internal/proxy/
COPY services/cloud-transport/split-media.patch /tmp/cloud-transport/
COPY services/cloud-transport/split_media.go services/cloud-transport/split_media_test.go internal/proxy/
COPY services/cloud-transport/tcp_only_test.go services/cloud-transport/udp_relay_only_test.go services/cloud-transport/tcp_start_port_test.go internal/iotc/
RUN git apply --check /tmp/cloud-transport/iotc-write-deadline.patch && \
    git apply /tmp/cloud-transport/iotc-write-deadline.patch && \
    git apply --check /tmp/cloud-transport/transport-progress.patch && \
    git apply /tmp/cloud-transport/transport-progress.patch && \
    git apply --check /tmp/cloud-transport/udp-receive-failure.patch && \
    git apply /tmp/cloud-transport/udp-receive-failure.patch && \
    git apply --check /tmp/cloud-transport/dtls-progress.patch && \
    git apply /tmp/cloud-transport/dtls-progress.patch && \
    git apply --check /tmp/cloud-transport/rdt-single-ack.patch && \
    git apply /tmp/cloud-transport/rdt-single-ack.patch && \
    git apply --check /tmp/cloud-transport/tcp-only.patch && \
    git apply /tmp/cloud-transport/tcp-only.patch && \
    git apply --check /tmp/cloud-transport/udp-relay-only.patch && \
    git apply /tmp/cloud-transport/udp-relay-only.patch && \
    git apply --check /tmp/cloud-transport/tcp-start-port.patch && \
    git apply /tmp/cloud-transport/tcp-start-port.patch && \
    git apply --check /tmp/cloud-transport/udp-socket-progress.patch && \
    git apply /tmp/cloud-transport/udp-socket-progress.patch && \
    git apply --check /tmp/cloud-transport/dtls-receive-burst.patch && \
    git apply /tmp/cloud-transport/dtls-receive-burst.patch && \
    git apply --check /tmp/cloud-transport/split-media.patch && \
    git apply /tmp/cloud-transport/split-media.patch && \
    CGO_ENABLED=0 go test -mod=vendor -p 2 ./internal/edge ./internal/edge/iotcedge ./internal/iotc ./internal/proxy ./internal/rdt
RUN CGO_ENABLED=0 GOOS=linux go build -mod=vendor -p 2 -trimpath \
    -ldflags "-s -w -X main.revision=$WORMHOLE_REVISION" \
    -o /out/seestar-wormhole-cli ./cmd/seestar-wormhole

FROM golang:1.27@sha256:fe517acaa580cc7915457080f850c37e618b3c1e750f98b58fc6429b605147a1 AS starfront-wireguard
WORKDIR /src
COPY services/starfront-wireguard/go.mod services/starfront-wireguard/go.sum ./
RUN go mod download
COPY services/starfront-wireguard/*.go ./
RUN CGO_ENABLED=0 go test ./... && \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags "-s -w" -o /out/starfront-wireguard .

FROM python:3.12-slim-bookworm AS adapter
ARG ALPACA_REVISION=7a2349e771c993cfa004572389870aede21f925f
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /opt/seestar-alp
RUN git init && git remote add origin https://github.com/smart-underworld/seestar_alp.git && \
    git fetch --depth 1 origin "$ALPACA_REVISION" && git checkout --detach FETCH_HEAD && \
    test "$(git rev-parse HEAD)" = "$ALPACA_REVISION" && rm -rf .git
RUN python -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

FROM python:3.12-slim-bookworm AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libgl1 libglib2.0-0 tzdata && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 65532 bridge && useradd --uid 65532 --gid 65532 --no-create-home bridge
COPY --from=wormhole /out/seestar-wormhole-cli /usr/local/bin/seestar-wormhole-cli
COPY --from=wormhole /src/LICENSE /src/NOTICE /usr/share/doc/seestar-wormhole/
COPY --from=starfront-wireguard /out/starfront-wireguard /usr/local/bin/starfront-wireguard
COPY --from=adapter /opt/venv /opt/venv
COPY --from=adapter /opt/seestar-alp /opt/seestar-alp
COPY services/gateway/gateway.py services/gateway/live_image.py /app/
COPY data/openngc-index.json data/openngc-metadata.json data/OPENNGC-LICENSE.txt /app/data/
COPY data/catalog /app/data/catalog
COPY services/bridge/supervisor.py services/bridge/run_adapter.py /app/
COPY scripts/derive-seestar-identity.py /app/derive_seestar_identity.py
COPY services/gateway/test_live_image.py /tmp/test_live_image.py
RUN /opt/venv/bin/python -c "import cv2, numpy" && \
    PYTHONPATH=/app /opt/venv/bin/python -m unittest discover -s /tmp -p test_live_image.py && \
    rm /tmp/test_live_image.py
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin TZ=America/Chicago \
    BRIDGE_DATA_DIR=/data BRIDGE_CONTROL_PORT=8099 \
    GATEWAY_BIND=:: GATEWAY_PORT=8080 \
    GATEWAY_JOURNAL=/data/gateway.sqlite \
    ALPACA_BASE_URL=http://127.0.0.1:5555 ALPACA_DEVICE_NUMBER=1 \
    ALPACA_IMAGING_ORIGIN=http://127.0.0.1:7556 \
    NATIVE_ALPACA_BASE_URL=http://127.0.0.1:32323 \
    TELESCOPE_HTTP_ORIGIN=http://127.0.0.1:8081 \
    BRIDGE_CONTROL_ORIGIN=http://127.0.0.1:8099
# The runtime prepares only its own mounted directory, then drops to UID65532.
# No telescope listener is published; Railway routes only this HTTP gateway.
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["python", "/app/supervisor.py"]
