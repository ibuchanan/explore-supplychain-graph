// Generated from openrpc.json; do not edit.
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
    "audit": "standard",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.invite": {
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ],
    "response": {
      "store": false
    }
  },
  "connections.import": {
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.list": {
    "execution": "asApp",
    "audit": "standard",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.accept": {
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.revoke": {
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "webhooks.set": {
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "webhooks.get": {
    "execution": "asApp",
    "audit": "standard",
    "authority": [
      "jira:administer"
    ]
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
