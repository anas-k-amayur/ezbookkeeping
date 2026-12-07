FROM golang:1.27.4-bookworm AS builder
WORKDIR /source
COPY upstream/go.mod upstream/go.sum ./
RUN go mod download
COPY upstream/ ./
RUN CGO_ENABLED=1 go build -trimpath -ldflags="-X main.Version=2.2.0 -X main.CommitHash=056a1ea" -o /ezbookkeeping-engine .

FROM python:3.12-slim-bookworm
WORKDIR /opt/ezbk
COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=builder /ezbookkeeping-engine .
COPY upstream/conf upstream/conf/
COPY upstream/public upstream/public/
COPY upstream/templates upstream/templates/
COPY upstream/LICENSE upstream/LICENSE
COPY backend/ backend/
RUN mkdir -p /run/ezbk && chown 10001:10001 /run/ezbk
USER 10001:10001
EXPOSE 8080
CMD ["python", "-m", "backend.gateway"]
