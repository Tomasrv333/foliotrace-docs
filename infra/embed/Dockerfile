# llama.cpp server (CPU) for local embeddings. The binaries come from Docker's model-runner
# image on Docker Hub; the GGUF model is mounted read-only from FOLIO_MODELS_DIR.
FROM docker/model-runner:llamacpp-cpu-v0.1.0@sha256:f74e9791a592b4bc15b51c9699f7e05cfdbb517e074ab74c382070c34b2cfe40 AS bin
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 curl && rm -rf /var/lib/apt/lists/*
COPY --from=bin --chmod=755 /com.docker.llama-server.native.linux.cpu.amd64 /opt/llama
ENV LD_LIBRARY_PATH=/opt/llama/lib:/opt/llama/bin
USER 65534
ENTRYPOINT ["/opt/llama/bin/llama-server"]
