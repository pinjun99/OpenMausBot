import assert from "node:assert/strict";
import test from "node:test";
import { openPrivacySettings } from "./privacy-settings.mjs";

function harness({ trusted = false, promptAccessibility = true } = {}) {
  const asked = [];
  const opened = [];
  const systemPreferences = {
    isTrustedAccessibilityClient(prompt) {
      asked.push(prompt);
      return trusted;
    },
  };
  return {
    asked,
    opened,
    open: (pane) => openPrivacySettings(pane, {
      available: true,
      openExternal: (url) => { opened.push(url); return true; },
      systemPreferences,
      promptAccessibility,
    }),
  };
}

test("opening Accessibility settings asks macOS first so the app is listed", () => {
  const run = harness();
  assert.equal(run.open("accessibility"), true);
  assert.deepEqual(run.asked, [true]);
  assert.deepEqual(run.opened, ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
});

test("opening Accessibility settings does not ask when permission prompts are off", () => {
  const run = harness({ promptAccessibility: false });
  assert.equal(run.open("accessibility"), true);
  assert.deepEqual(run.asked, []);
  assert.deepEqual(run.opened, ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
});

test("opening another privacy pane does not ask for Accessibility", () => {
  const run = harness();
  assert.equal(run.open("screen"), true);
  assert.deepEqual(run.asked, []);
  assert.deepEqual(run.opened, ["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"]);
});

test("Accessibility is not asked where System Settings cannot be opened", () => {
  const asked = [];
  assert.equal(openPrivacySettings("accessibility", {
    available: false,
    openExternal: () => { throw new Error("unused"); },
    systemPreferences: { isTrustedAccessibilityClient(prompt) { asked.push(prompt); return false; } },
    promptAccessibility: true,
  }), false);
  assert.deepEqual(asked, []);
});
