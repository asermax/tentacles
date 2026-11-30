import * as Schema from "effect/Schema";

const commandFields = { command: Schema.String, backend: Schema.String };

const outputFields = {
  exitCode: Schema.NullOr(Schema.Finite),
  stdout: Schema.String,
  stderr: Schema.String,
};

/**
 * What the exec tool answers. The agent reads it as JSON without the tag: an `error` field always
 * means the tool failed, and the other fields say how far the command got. The members run from
 * the most fields to the fewest, because decoding the JSON takes the first member that fits.
 */
export const ExecResult = Schema.Union([
  Schema.Struct({
    _tag: Schema.tagDefaultOmit("interrupted"),
    ...commandFields,
    ...outputFields,
    error: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.tagDefaultOmit("notStarted"),
    ...commandFields,
    error: Schema.String,
  }),
  Schema.Struct({ _tag: Schema.tagDefaultOmit("ran"), ...commandFields, ...outputFields }),
]).pipe(Schema.toTaggedUnion("_tag"));

export type ExecResult = typeof ExecResult.Type;
