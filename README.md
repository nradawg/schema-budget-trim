# schema-budget-trim

Shrink the schema you show the model to a token budget without shrinking the contract you enforce.

```ts
import { trimSchema } from 'schema-budget-trim';

const { rendered, tokens, applied, kept, warnings } = trimSchema(toolSchema, {
  budget: 400,
  counter: providerTokenizer,   // required, see below
});

sendToolDefinition({ name: 'poll_job', schema: rendered });
validateArguments(toolSchema, call.arguments);   // still the original
```

`trimSchema` returns a projection. It is a real JSON Schema, it is safe to put in a prompt, and it is never what you validate against. The schema you validate against does not change.

## Descriptions are not prose, and dropping them first is the bug

The obvious trimmer sorts the schema by size, deletes descriptions because descriptions are commentary, and shortens long enums only when it has to. Both halves of that policy are backwards.

Shortening an enum is the loud failure. The model picks a value outside the shortened list, the validator rejects the call, an error lands somewhere a human reads it. Which is exactly why teams reach for descriptions first: nothing visibly breaks.

Nothing visibly breaks because nothing checks a description. For a model the description is the type, and it is routinely the only place a unit is ever stated:

```json
{
  "timeout": {
    "type": "integer",
    "minimum": 1,
    "maximum": 3600,
    "description": "How long to wait before giving up, in seconds."
  }
}
```

Delete that sentence and the schema still says integer, still says 1 to 3600. The caller meant five minutes. The model sends `5`. The validator accepts `5`, because `5` is an integer between 1 and 3600. The tool waits five seconds, returns early, and the agent goes on to reason about an empty result as though it were a fact about the world. No layer errors, no test fails, and the trimmer's report says it saved nine tokens.

Units are the clearest case, not the only one. The same sentence is the only carrier of a base (`hex encoded`), an index origin (`1-indexed`), a timezone (`UTC`), a coordinate order (`[lat, lon]`), a boundary (`inclusive`), or a side effect (`this cannot be undone`). All of them survive validation. None of them survive a size sort.

## Signals, and an inverted burden of proof

The library separates two things that both have to reach the model.

A **constraint** is something a validator checks: `type`, `enum`, `pattern`, `maximum`, `required`. Losing one produces a rejected call.

A **signal** is meaning that lives only in an annotation: `unit:second`, `encoding:hex`, `indexing:one-based`, `effect:irreversible`. No validator checks a signal, so losing one produces a call that passes every check and does the wrong thing.

Annotations are read for signals, and the default verdict on text is **keep**. Removal requires a positive proof that the same information is recoverable from something that survives in the projection:

- the property name, so `"The timeout in seconds."` is removable on `timeout_seconds` and not on `timeout`
- an enforced keyword, so `"One of fast, thorough."` is removable when `enum` is exactly `["fast", "thorough"]`, and kept when the enum has a third value
- another annotation at the same path, so `examples: ["2026-01-02T03:04:05Z"]` is removable once `"format": "date-time"` says the same thing, and kept when it is the only statement of the shape

The proofs are narrow by design. They cover the phrasings a schema author writes when restating the machine-checked part of the schema in English, which is the only case where the text is provably free. Prose the library does not recognise is kept, and a lexicon miss therefore shows up as a budget that is harder to reach rather than as a unit that quietly left the building.

The guard on all of it runs first: a sentence that introduces a signal nothing else at that path states is kept even when it looks like a textbook restatement. `"One of 5, 15, in minutes."` on `enum: ["5", "15"]` matches the enum proof perfectly and is still kept, because dropping it takes the minutes with it.

## Four tiers, and no fifth one

Nothing in a later tier happens while an earlier one still has something to give.

**A, lossless.** Compact JSON instead of indented JSON. `$comment`, which the specification reserves for schema maintainers. Definitions nothing references. Definitions with exactly one reference, written out at that one place. Nothing a model could read changes.

**B, proved recoverable.** Whole annotations with a proof for every sentence.

**C, sentence level.** The recoverable sentences inside an annotation that also has sentences worth keeping. `"How long to wait, in seconds. See the documentation for details."` becomes `"How long to wait, in seconds."`, because the model cannot open your documentation and the unit is not negotiable.

**D, explicit capability loss.** Optional properties named by the caller in `dropOptionalProperties`. This is not compression: the model can no longer use that parameter. It is never chosen on the library's own initiative, a property listed in `required` is refused, and a property reached through a shared definition is refused because there is no place to delete it that affects only one path.

There is no tier that drops meaning. When the tiers run out, the call fails:

```
The schema does not fit in 80 tokens. Every safe move has been applied and the smallest
projection this library will produce is 91 tokens, which is 11 over. Reaching the budget
from here would mean removing something the model needs, and the largest such items are
#/properties/timeout/description (46 characters, carries unit:second) ...
Raise the budget to at least 91, move a unit into the property name so the name carries
it instead of the sentence, or list a parameter you can live without in
dropOptionalProperties.
```

A trimmer that always succeeds is a trimmer that eventually ships a schema whose numbers have lost their units.

## The gate, run on its own output

Before anything is returned, the projection is re-resolved from scratch and compared against the enforced schema at every instance path. Missing constraint, missing signal, missing node: nothing comes back.

That gate is exported, because a hand-written short schema deserves the same check:

```ts
import { verifyProjection } from 'schema-budget-trim';

const report = verifyProjection(enforcedSchema, myShorterSchema);
// report.ok === false
// [{ kind: 'lost-signal', severity: 'weaker', path: '#/properties/timeout',
//    detail: 'The projection loses unit:second at #/properties/timeout. No validator
//             checks that, so nothing will reject the resulting call ...' }]
```

Comparison is by **instance path**, meaning the path a value takes rather than the place the JSON is stored. Inlining a `$ref` moves JSON without moving any value, so it compares equal. Reordering an `enum` compares equal, since an enum is a set written as an array. Shortening one does not.

Violations come in two severities. `weaker` means the projection promises less than the validator enforces, and that is fatal. `divergent` means the projection says something the enforced schema does not say, such as an invented property or a `multipleOf` nobody checks. That is a real problem and a loud one, so it is reported without failing the check.

## Provider tool definitions

Nobody holds a bare JSON Schema. `trimTool` and `trimTools` take the tool definitions you already send and return the same shape with only the parameter schema replaced:

```ts
import { trimTools } from 'schema-budget-trim';

const { tools, trimmed, passedThrough, tokens } = trimTools(myTools, {
  budget: 400,                  // per schema, not per tool and not for the list
  counter: providerTokenizer,
});

client.messages.create({ tools, ... });   // validate arguments against myTools, not tools
```

Recognised shapes: Anthropic (`input_schema`), OpenAI Chat Completions (`function.parameters`), OpenAI Responses (`type: "function"` with top level `parameters`), and MCP `tools/list` entries (`inputSchema`). `trimTools` also accepts the MCP result object `{ tools: [...] }`. Entries with no parameter schema, such as provider hosted tools, are returned untouched and listed in `passedThrough`. The tool name, the tool level description and every other field are never changed, and the input is never modified. A failure is rethrown with the tool name in front and the original error code.

Options can be a function of the located tool when tools need different budgets or `dropOptionalProperties`: `trimTools(tools, (t) => ({ budget: t.name === 'search' ? 800 : 300, counter }))`.

The returned tool holds the projection as an object, because that is what provider SDKs take. The SDK serialises it compactly, which is not longer in characters than the rendering that was measured. How a provider lays tool definitions out internally is outside what this library can see.

## The counter is required, and that is deliberate

There is no default. `estimateSchemaTokens` is exported and `trimSchema` refuses it by identity. It divides character length by a constant, which is roughly right for ASCII JSON and wrong in the direction that matters for enums of non-ASCII values and long identifiers. A budget enforced with a guess is not a budget.

Ship `result.rendered` rather than re-rendering `result.schema`. Switching between indented and compact output is itself one of the moves, so a re-render with the wrong indent can undo the trim.

## What it refuses to reason about

The library fails rather than guessing when it cannot see the whole contract: a `$ref` to another document, a `$ref` with no target, a `$id` below the root (which re-bases every reference under it), a counter that returns `NaN` instead of throwing. Each one would leave some part of the contract unknown, and an unknown part is exactly where a projection ends up weaker than the thing it stands in for.

Unknown keywords are the same principle from the other side. A keyword this library has never heard of is assumed to be enforced by somebody, so it survives byte for byte instead of being dropped as clutter.

## Known limitations

**The lexicon is a word list.** It knows the conventions it knows. A domain unit it has never seen reads as ordinary prose, and ordinary prose is kept, so the cost is a tighter budget rather than a lost signal. Pass `lexicon` to add your own terms. The list also over-matches on purpose: a bare "min" abbreviating "minimum" registers as `unit:minute` and keeps a sentence that could have gone.

**Signals are compared per path, not per sentence.** Two sentences that both state seconds mean either one may be removed while the other stays. That is correct for the model and it does mean the surviving wording may not be the wording you would have picked.

**The budget covers the rendered schema and nothing else.** The tool name, the tool description, the envelope and every other tool in the request are not counted here. Subtract them from the budget you pass.

**Meaning that lives at one path and governs another is kept, not moved.** A sentence on `end` that constrains `start` stays where it is. If you rewrite a projection by hand and move it, `verifyProjection` reports a loss at one path and an addition at the other rather than recognising the move.

**Sibling keywords next to a `$ref` are read with 2020-12 semantics**, where they apply. A draft-07 schema that relies on them being ignored is therefore read as stricter than it is. That direction is safe for the gate and can keep annotations that could have gone.

**The only lossy move is the one you ask for.** There is no prose rewriting, no summarising, no restructuring of `anyOf`, and no replacing an enum with a pattern that happens to match today's values. If a 400 value enum is your cost, nothing in here helps, and the warning in `result.warnings` says so rather than pretending otherwise.

**The classifier reads English.**

## Test

```bash
npm install
npm test   # 94 tests: signal extraction, redundancy proofs, tier order, refusals, the gate
```

The adversarial cases run a deliberately naive trimmer, one that deletes every description and shortens every long enum, and assert that the gate catches what it destroyed.

## License

MIT
