import { commonContentionIds, runContentionCase, type CommonContentionId, type ContentionFixture } from "./contention.js";
import type { ReleaseImplementation, ReleaseScenarioCase, ReleaseScenarioContext } from "./scenario-manifest.js";

export function commonContentionCases(
  implementation: ReleaseImplementation,
  setup: (context: ReleaseScenarioContext, id: CommonContentionId) => Promise<ContentionFixture>,
): readonly ReleaseScenarioCase[] {
  return commonContentionIds(implementation).map((id) => ({
    id,
    surface: "contention",
    run: (context) => runContentionCase({
      ...context,
      id,
      applicationProcessIds: context.origins.map((_, index) => context.originProcessId(index)),
    }, () => setup(context, id)),
  }));
}
