import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import React from "react";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const filename = path.join(root, "lib/driver-selection.ts");
const output = ts.transpileModule(readFileSync(filename, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  fileName: filename,
}).outputText;
const compiled = { exports: {} };
vm.runInNewContext(output, {
  module: compiled,
  exports: compiled.exports,
  require: name => name === "@/lib/order-drivers" ? { getServiceDriver: () => "" } : require(name),
});

function driverDialogHarness(props) {
  const states = [];
  let stateCursor = 0;
  const hooks = {
    useState(initial) {
      const index = stateCursor++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], value => {
        states[index] = typeof value === "function" ? value(states[index]) : value;
      }];
    },
    useRef: current => ({ current }),
    useEffect() {},
  };
  const componentSource = path.join(root, "components/driver-selection-dialog.tsx");
  const componentOutput = ts.transpileModule(readFileSync(componentSource, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: componentSource,
  }).outputText;
  const component = { exports: {} };
  vm.runInNewContext(componentOutput, {
    module: component,
    exports: component.exports,
    require: name => {
      if (name === "react") return hooks;
      if (name === "@/lib/driver/shifts") return { shiftStatusSchema: { parse: value => value } };
      if (name === "@/lib/driver-selection") return compiled.exports;
      if (name === "@/lib/vehicle-compliance") return { getJapanDate: () => "2026-12-09" };
      if (name === "@/lib/driver-license") return { isDriverLicenseExpired: () => false };
      return require(name);
    },
    console: { error() {} },
  });
  const { DriverSelectionDialog } = component.exports;
  return {
    render() {
      stateCursor = 0;
      return DriverSelectionDialog(props);
    },
  };
}

const walk = node => !React.isValidElement(node) ? [] :
  [node, ...React.Children.toArray(node.props.children).flatMap(walk)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node) :
  React.isValidElement(node) ? React.Children.toArray(node.props.children).map(text).join("") : "";

test("active driver filter includes only drivers explicitly marked as employed", () => {
  const drivers = [
    { id: "active", employmentStatus: "在職" },
    { id: "leave", employmentStatus: "休暇" },
    { id: "departed", employmentStatus: "離職" },
    { id: "unknown" },
  ];

  assert.deepEqual(
    compiled.exports.filterDriversByEmploymentStatus(drivers, "在職").map(driver => driver.id),
    ["active"],
  );
});

test("salary driver picker defaults to active drivers and shows all when unchecked", () => {
  const harness = driverDialogHarness({
    drivers: [
      { id: "active", name: "Active", employmentStatus: "在職" },
      { id: "leave", name: "On leave", employmentStatus: "休暇" },
      { id: "departed", name: "Departed", employmentStatus: "離職" },
    ],
    selected: "",
    onSelect() {},
    onClose() {},
    allowManual: false,
    showServiceDays: false,
    showActiveDriversFilter: true,
    enforceLicense: false,
    today: "2026-12-09",
  });
  const render = () => walk(harness.render());
  const checkbox = () => render().find(node => node.type === "input" && node.props.type === "checkbox");
  const names = () => render().filter(node => node.type === "button" && node.props["aria-pressed"] !== undefined).map(text);

  assert.equal(checkbox().props.checked, true);
  assert.deepEqual(names(), ["Active"]);
  checkbox().props.onChange({ target: { checked: false } });
  assert.equal(checkbox().props.checked, false);
  assert.deepEqual(names().sort(), ["Active", "On leave", "Departed"].sort());
});
