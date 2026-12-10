FROM rust:1-slim-bookworm AS builder
WORKDIR /app
RUN printf '[workspace]\nmembers = ["crates/signaling"]\nresolver = "2"\n' > Cargo.toml
RUN mkdir -p crates/signaling/src && echo 'fn main() {}' > crates/signaling/src/main.rs && touch crates/signaling/src/lib.rs
COPY crates/signaling/Cargo.toml crates/signaling/Cargo.toml
RUN cargo build --release -p lanvoice-signaling
COPY crates/signaling/src crates/signaling/src
RUN touch crates/signaling/src/main.rs crates/signaling/src/lib.rs && cargo build --release -p lanvoice-signaling

FROM debian:bookworm-slim
RUN useradd -m -u 10001 app && mkdir -p /data && chown app:app /data
COPY --from=builder /app/target/release/lanvoice-signaling /usr/local/bin/lanvoice-signaling
USER app
# Named volumes seeded from the image inherit this ownership, so the
# app user can create AUTH_DB_PATH under /data on a fresh volume.
VOLUME ["/data"]
ENV PORT=8080
EXPOSE 8080
CMD ["lanvoice-signaling"]
