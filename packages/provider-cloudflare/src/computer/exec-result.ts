import * as Schema from "effect/Schema";

const commandFields = { command: Schema.String, backend: Schema.String };

const streamFields = { stdout: Schema.String, stderr: Schema.String };

/**
 * What the exec tool answers. The agent reads it as JSON without the tag: an `error` field always
 * means the tool failed, and the other fields say how far the command got. Only a command that
 * ran to the end has an exit code that is always a number, and only its non-zero exit code is a
 * failure without an `error`. The members run from the most fields to the fewest, because decoding
 * the JSON takes the first member that fits.
 */
export const ExecResult = Schema.Union([
  Schema.Struct({
    _tag: Schema.tagDefaultOmit("interrupted"),
    ...commandFields,
    exitCode: Schema.NullOr(Schema.Finite),
    ...streamFields,
    error: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.tagDefaultOmit("notStarted"),
    ...commandFields,
    error: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.tagDefaultOmit("ran"),
    ...commandFields,
    exitCode: Schema.Finite,
    ...streamFields,
  }),
]).pipe(Schema.toTaggedUnion("_tag"));

export type ExecResult = typeof ExecResult.Type;
