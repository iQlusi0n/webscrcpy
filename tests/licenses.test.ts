import { expect, test } from "bun:test";
import { renderThirdPartyLicenses, THIRD_PARTY_LICENSES_FILE } from "../scripts/third-party-licenses.ts";

test("THIRD_PARTY_LICENSES covers what is installed (run scripts/third-party-licenses.ts after changing dependencies)", async () => {
  // a release ships this file next to the binary: a dependency added or bumped without it would
  // be redistributed without its licence
  expect(await Bun.file(THIRD_PARTY_LICENSES_FILE).text()).toBe(await renderThirdPartyLicenses());
});
