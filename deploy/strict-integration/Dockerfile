FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS fixture
WORKDIR /src
COPY deploy/strict-proof/go.mod ./
COPY deploy/strict-proof/fixture ./fixture
RUN mkdir /out && go build -o /out/fixture ./fixture && /out/fixture
FROM node:24-bookworm-slim AS harness
WORKDIR /test
COPY --from=fixture /out/ca.pem /out/key.pem /out/fixture ./
COPY deploy/strict-integration/*.mjs ./
CMD ["node", "provider.mjs"]
