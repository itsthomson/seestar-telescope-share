# Build from the repository root: docker build -f services/gateway/Dockerfile .
FROM python:3.13-slim
WORKDIR /app
RUN groupadd --gid 10001 gateway && useradd --uid 10001 --gid 10001 --no-create-home gateway && mkdir -p /app/state && chown gateway:gateway /app/state
COPY --chown=gateway:gateway services/gateway/gateway.py services/gateway/live_image.py /app/
COPY --chown=gateway:gateway data/openngc-index.json data/openngc-metadata.json data/OPENNGC-LICENSE.txt /app/data/
COPY --chown=gateway:gateway data/catalog /app/data/catalog
USER 10001:10001
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 GATEWAY_BIND=0.0.0.0 GATEWAY_PORT=8080 GATEWAY_JOURNAL=/app/state/gateway.sqlite
EXPOSE 8080
CMD ["python", "/app/gateway.py"]
