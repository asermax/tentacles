import { deploymentOf } from "../src/deployment";

/** The deployment the test Workers run as; its hosts resolve nowhere. */
export const testDeployment = deploymentOf({
  name: "tentacles-test",
  zone: "example.test",
  hasPreviews: true,
});

/** The Worker secrets and deploy variables the tests bind; the Worker reads them as plain text. */
export const testSecrets = {
  TENTACLES_API_KEY: "test-api-key-0123456789abcdef0123456789",
  TENTACLES_CLAUDE_TOKEN: "test-claude-token",
  TENTACLES_GITHUB_TOKEN: "test-github-token",
  TENTACLES_CDP_SECRET: "test-cdp-secret-0123456789abcdef0123456789",
  TENTACLES_GIT_AUTHOR_NAME: "Test Author",
  TENTACLES_GIT_AUTHOR_EMAIL: "author@test.invalid",
} as const;
