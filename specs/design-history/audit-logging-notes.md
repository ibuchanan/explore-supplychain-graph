# Audit logs: 5 Ws and 1 H

Who initiated the event? The record must uniquely identify the actor responsible for the action. Rather than relying solely on mutable display names, this means logging immutable identifiers such as a user ID, service account name, or API key ID, paired with the actor's active role and originating network metadata like the source IP address.

What action occurred, and did it succeed? The log needs a clear, standardized description of the operation performed (such as user.role.updated or database.record.exported) along with the exact outcome. Capturing both successes and failures—including specific HTTP status codes or denial reasons—is essential for spotting unauthorized access attempts or system errors.

When did it happen? Every entry requires a high-precision, timezone-unambiguous timestamp, ideally formatted in ISO 8601 UTC (e.g., 2026-11-25T12:19:00.123Z). Accurate, synchronized timestamps allow investigators to stitch together events across multiple microservices in exact chronological order.

Where did it occur? The record must pinpoint both the target resource affected and the infrastructure environment where the event took place. This includes specific object identifiers (like a file path, database table, or invoice_9821), as well as system-level details such as the service name, hostname, cloud region, or API endpoint.

Why did the action happen? While intent cannot always be inferred automatically, the log should capture the operational or authorization context behind the request. Linking the event to a distributed trace ID, session ID, policy rule, or administrative justification (such as a support ticket number) explains why the system permitted or triggered the behavior.

How was the action performed? Finally, the record should describe the mechanism and state change involved. This covers the client interface (e.g., Web UI, CLI, or SDK user-agent), the authentication method used (such as SSO, MFA, or an OAuth token), and a diff of the before and after values whenever data or configurations are modified.
