// Generated from src/rpc/openrpc.json; do not edit.
export const webPolicy = {
  "workdown.export": {
    "web": true,
    "execution": "asUser",
    "audit": "standard"
  },
  "docs.read": {
    "web": true,
    "execution": "asApp",
    "audit": "standard"
  },
  "exchange.start": {
    "web": true,
    "execution": "asUser",
    "audit": "standard"
  },
  "document.get": {
    "web": true,
    "execution": "asApp",
    "audit": "standard"
  },
  "exchange.status": {
    "web": true,
    "execution": "asUser",
    "audit": "standard"
  },
  "publication.status": {
    "web": true,
    "execution": "asApp",
    "audit": "standard"
  },
  "logs.list": {
    "web": true,
    "execution": "asApp",
    "audit": "standard"
  },
  "connections.invite": {
    "web": true,
    "execution": "asApp",
    "audit": "critical"
  },
  "connections.import": {
    "web": true,
    "execution": "asApp",
    "audit": "critical"
  },
  "connections.list": {
    "web": true,
    "execution": "asApp",
    "audit": "standard"
  },
  "connections.accept": {
    "web": true,
    "execution": "asApp",
    "audit": "critical"
  },
  "connections.revoke": {
    "web": true,
    "execution": "asApp",
    "audit": "critical"
  },
  "webhooks.set": {
    "web": true,
    "execution": "asApp",
    "audit": "critical"
  },
  "webhooks.get": {
    "web": true,
    "execution": "asApp",
    "audit": "standard"
  },
  "bugSharing.set": {
    "web": true,
    "execution": "asUser",
    "audit": "standard"
  },
  "bugSharing.get": {
    "web": true,
    "execution": "asUser",
    "audit": "standard"
  }
} as const;
