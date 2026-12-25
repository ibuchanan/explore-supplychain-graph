# Accept schema annotations in the bounded OpenRPC profile

<!-- cspell:words supplychain Rovo -->

<!-- Draft for the `forge-ahead-rpc` repository. Move it there when filing. -->

**Requested by:** `explore-supplychain-graph`, ticket 31 (conform the Command
catalog to the bounded profile).

**What to build:** The generator's bounded profile accepts the JSON Schema
annotation keywords `title`, `description`, and `examples` in component,
param, and result schemas. They don't affect validation. The published
discovery document (`webDocument` / `rpc.discover`) keeps `title` and
`description` on those schemas, and on params.

**Why:** The profile allows exactly 17 schema keywords today. It rejects any
other key, so a catalog that documents its schemas fails generation:

```text
#/components/schemas/BugSharingProjectId: unsupported keyword title
```

The app's reviewed catalog carries 34 `title`, 56 `description`, and 1
`examples` inside schemas. Some of this is contract text that agents act on,
not labels. For example, on `InvitationBundle.bootstrapSecret`: "Secret input
for import and one-time output for invite only". The discovery view keeps
method `summary` and `description`, but it drops param descriptions and all
schema annotations. Agents such as SCG Scout and Rovo, reading
`rpc.discover`, would lose that documentation.

Workarounds are worse:

- **Folding into method descriptions:** field meaning ends up in long prose,
  away from the field.
- **Stripping before generation:** the reviewed catalog and the generated
  contract diverge.

**Acceptance:**

- [ ] `validateSchema` accepts `title` and `description` as strings, and
  `examples` as an array of values, on any schema node. Validation behavior and
  generated validators don't change.
- [ ] Annotation values are bounded so discovery stays within the response
  limits, for example a maximum string length. They are reviewed like
  `summary` and `description`.
- [ ] `webDocument` keeps `title` and `description` on schemas and params, and
  preserves them through `$ref` resolution. Whether `examples` is published is
  your call; method-level OpenRPC `examples` already carry worked values.
- [ ] Document the profile change in the library's profile reference.

**Unblocks:** ticket 31's annotation criterion and one-off generation, ticket
32 (generate the contract with the library), and ticket 37 (serve the
library-published discovery document). Until then the app keeps serving its
full reviewed document from `completeDiscovery` in `src/rpc/index.ts`.
