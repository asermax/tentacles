import * as Config from "effect/Config";

interface DeploymentSettings {
  readonly name: string;
  readonly zone: string;
  readonly hasPreviews: boolean;
}

/**
 * Every name and host of one deploy, derived from its name and its zone, so that two deploys share
 * neither a Worker nor a host.
 */
export const deploymentOf = ({ name, zone, hasPreviews }: DeploymentSettings) => {
  // A first-level name under the zone, so Universal SSL covers it and the zone's wildcard record
  // resolves it.
  const previewSuffix = `-${name}-preview.${zone}`;

  // workers.dev serves a Worker under its own name with no domain to attach, and has no wildcard
  // hosts for previews.
  const hasCustomDomain = !zone.endsWith(".workers.dev");

  return {
    name,
    zone,
    hasCustomDomain,
    hasPreviews: hasPreviews && hasCustomDomain,
    /** The Worker API's host, a Worker Custom Domain or its workers.dev address; the browser's CDP address points at it too. */
    apiHost: `${name}.${zone}`,
    previewSuffix,
    /** The Worker route that sends every preview host to the Worker. */
    previewRoute: `*${previewSuffix}/*`,
    /** The AI Gateway the gateway provider goes through, declared by the stack. */
    gatewayId: name,
    workspaceWorkerName: `${name}-workspace`,
    codemodeWorkerName: `${name}-codemode`,
  };
};

export type Deployment = ReturnType<typeof deploymentOf>;

/** The deployment the deploy variables describe. None has a default: a deploy names its own account's hosts. */
export const DeploymentConfig = Config.all({
  name: Config.String("TENTACLES_NAME"),
  zone: Config.String("TENTACLES_ZONE"),
  hasPreviews: Config.Boolean("TENTACLES_PREVIEWS"),
}).pipe(Config.map(deploymentOf));
