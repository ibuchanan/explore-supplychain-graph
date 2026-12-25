// Generated from src/rpc/openrpc.json; do not edit.
export const webPolicy = {
  "workdown.export": {
    "execution": "asUser",
    "audit": "standard"
  },
  "docs.read": {
    "execution": "asApp",
    "audit": "standard"
  },
  "exchange.start": {
    "execution": "asUser",
    "audit": "standard"
  },
  "document.get": {
    "execution": "asApp",
    "audit": "standard"
  },
  "exchange.status": {
    "execution": "asUser",
    "audit": "standard"
  },
  "publication.status": {
    "execution": "asApp",
    "audit": "standard"
  },
  "logs.list": {
    "execution": "asApp",
    "audit": "standard"
  },
  "connections.invite": {
    "execution": "asApp",
    "audit": "critical"
  },
  "connections.import": {
    "execution": "asApp",
    "audit": "critical"
  },
  "connections.list": {
    "execution": "asApp",
    "audit": "standard"
  },
  "connections.accept": {
    "execution": "asApp",
    "audit": "critical"
  },
  "connections.revoke": {
    "execution": "asApp",
    "audit": "critical"
  },
  "webhooks.set": {
    "execution": "asApp",
    "audit": "critical"
  },
  "webhooks.get": {
    "execution": "asApp",
    "audit": "standard"
  },
  "bugSharing.set": {
    "execution": "asUser",
    "audit": "standard"
  },
  "bugSharing.get": {
    "execution": "asUser",
    "audit": "standard"
  }
} as const;
