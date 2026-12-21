import { PreviewRouter, PreviewToken } from "@tentacles/contracts/preview-router";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Deployment } from "./deployment";

const decodeToken = Schema.decodeUnknownOption(PreviewToken);

export const isPreviewHost = ({ previewSuffix }: Deployment, host: string) =>
  host.endsWith(previewSuffix);

/** The token a preview host names; none when the part before the suffix is not a token. */
export const previewTokenOf = (
  { previewSuffix }: Deployment,
  host: string,
): Option.Option<PreviewToken> => decodeToken(host.slice(0, -previewSuffix.length));

export const previewRouterLayer = ({ previewSuffix }: Deployment) =>
  Layer.succeed(
    PreviewRouter,
    PreviewRouter.of({
      url: (token) => Effect.succeed(`https://${token}${previewSuffix}`),
    }),
  );
