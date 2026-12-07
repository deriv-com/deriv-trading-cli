import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

type Field = {
  type: string;
  id?: string;
  attributes: { label?: string; description?: string; value?: string };
  validations?: { required?: boolean };
};
type Config = { blank_issues_enabled: boolean; contact_links: unknown[] };
type Form = { name: string; labels: string[]; body: Field[] };

const root = new URL("../", import.meta.url);
const read = (path: string): unknown => parse(readFileSync(new URL(path, root), "utf8"));
const config = read(".github/ISSUE_TEMPLATE/config.yml") as Config;
const bugForm = read(".github/ISSUE_TEMPLATE/bug_report.yml") as Form;
const featureForm = read(".github/ISSUE_TEMPLATE/feature_request.yml") as Form;
const fieldsOf = (form: Form) => form.body.filter((element) => element.type !== "markdown");

test("[ITPL-001] the issue template config turns off blank issues", () => {
  expect(config.blank_issues_enabled).toBe(false);
});

test("[ITPL-002] the issue template config links account and trading questions to Deriv support", () => {
  expect(config.contact_links).toContainEqual({
    name: "Account or trading question",
    url: "https://deriv.com/help-centre",
    about: "For questions about your Deriv account, deposits or trades, contact Deriv support. Never post tokens, account IDs or balances here.",
  });
});

test("[ITPL-003] the issue template config links security reports to private advisories", () => {
  expect(config.contact_links).toContainEqual({
    name: "Report a security vulnerability",
    url: "https://github.com/deriv-com/deriv-trading-cli/security/advisories/new",
    about: "Report security issues privately, not in a public issue. You can also email security@deriv.com.",
  });
});

test("[ITPL-004] the bug report form is named Bug report and carries the bug label", () => {
  expect(bugForm.name).toBe("Bug report");
  expect(bugForm.labels).toEqual(["bug"]);
});

test("[ITPL-005] the bug report form opens with the warning about tokens, account IDs and balances", () => {
  const first = bugForm.body[0]!;
  expect(first.type).toBe("markdown");
  expect(first.attributes.value).toBe(
    "**Never paste tokens, account IDs or balances, or one-time WebSocket URLs.** Replace them with made-up values, such as the account ID `ROT90000002`.\n",
  );
});

test("[ITPL-006] the bug report form requires the CLI version and what happened", () => {
  const found = fieldsOf(bugForm);
  expect(found.map((field) => field.attributes.label)).toEqual(["CLI version", "What happened?"]);
  for (const field of found) expect(field.validations?.required).toBe(true);
  expect(found[0]!.attributes.description).toContain("`deriv --version`");
  expect(found[1]!.attributes.description).toMatch(/command.*expected.*saw/);
});

test("[ITPL-007] the feature request form is named Feature request, carries the enhancement label, opens with the warning and requires a proposal", () => {
  expect(featureForm.name).toBe("Feature request");
  expect(featureForm.labels).toEqual(["enhancement"]);
  const first = featureForm.body[0]!;
  expect(first.type).toBe("markdown");
  expect(first.attributes.value).toBe(bugForm.body[0]!.attributes.value);
  const found = fieldsOf(featureForm);
  expect(found.map((field) => field.attributes.label)).toEqual(["What would you like the CLI to do?"]);
  expect(found).toHaveLength(1);
  expect(found[0]!.type).toBe("textarea");
  expect(found[0]!.id).toBe("proposal");
  expect(found[0]!.validations?.required).toBe(true);
});
