// Generated from openrpc.json; do not edit.
export const reviewedPolicy = {
  "workdown.export": {
    "callPath": [
      "web",
      "action"
    ],
    "execution": "asUser",
    "audit": "standard"
  },
  "docs.read": {
    "callPath": [
      "web",
      "action"
    ],
    "execution": "asApp",
    "audit": "standard"
  },
  "exchange.start": {
    "callPath": [
      "web"
    ],
    "execution": "asUser",
    "audit": "standard"
  },
  "document.get": {
    "callPath": [
      "web",
      "resolver",
      "action"
    ],
    "execution": "asApp",
    "audit": "standard"
  },
  "exchange.status": {
    "callPath": [
      "web",
      "action"
    ],
    "execution": "asUser",
    "audit": "standard"
  },
  "publication.status": {
    "callPath": [
      "web",
      "action"
    ],
    "execution": "asApp",
    "audit": "standard"
  },
  "logs.list": {
    "callPath": [
      "web",
      "resolver",
      "action"
    ],
    "execution": "asApp",
    "audit": "standard",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.invite": {
    "callPath": [
      "web",
      "resolver"
    ],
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
    "callPath": [
      "web",
      "resolver"
    ],
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.list": {
    "callPath": [
      "web",
      "resolver",
      "action"
    ],
    "execution": "asApp",
    "audit": "standard",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.accept": {
    "callPath": [
      "web",
      "resolver"
    ],
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "connections.revoke": {
    "callPath": [
      "web",
      "resolver"
    ],
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "webhooks.set": {
    "callPath": [
      "web",
      "resolver"
    ],
    "execution": "asApp",
    "audit": "critical",
    "authority": [
      "jira:administer"
    ]
  },
  "webhooks.get": {
    "callPath": [
      "web",
      "resolver"
    ],
    "execution": "asApp",
    "audit": "standard",
    "authority": [
      "jira:administer"
    ]
  },
  "bugSharing.set": {
    "callPath": [
      "web",
      "resolver"
    ],
    "execution": "asUser",
    "audit": "standard"
  },
  "bugSharing.get": {
    "callPath": [
      "web",
      "resolver"
    ],
    "execution": "asUser",
    "audit": "standard"
  }
} as const;
