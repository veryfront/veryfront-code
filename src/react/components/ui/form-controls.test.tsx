import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { Button, LoadingButton } from "./button.tsx";
import { CheckboxField } from "./checkbox.tsx";
import { Input } from "./input.tsx";
import { RadioField, RadioGroup } from "./radio.tsx";
import { Slider } from "./slider.tsx";
import { SwitchField } from "./switch.tsx";
import { Toggle } from "./toggle.tsx";

async function withControls(
  run: (host: HTMLElement, render: (element: ReactElement) => void) => void,
) {
  const restore = installComponentDom(new JSDOM('<div id="root"></div>'));
  const host = document.getElementById("root")!;
  // The client renderer detects native input event support when it loads.
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    run(host, (element) => flushSync(() => root.render(element)));
  } finally {
    await unmountReactRoot(root);
    restore();
  }
}

it("blocks submits while busy and preserves an explicit disabled state after loading", () =>
  withControls((host, render) => {
    let submits = 0;
    const show = (loading: boolean, disabled: boolean) =>
      render(
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submits++;
          }}
        >
          <Button>Preview</Button>
          <LoadingButton type="submit" isLoading={loading} disabled={disabled}>Save</LoadingButton>
        </form>,
      );
    show(true, false);
    const preview = host.querySelector("button")!;
    const save = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    assertEquals(preview.type, "button");
    assert(save.disabled);
    assertEquals(save.getAttribute("aria-busy"), "true");
    save.click();
    show(false, true);
    assert(save.disabled);
    assert(!save.hasAttribute("aria-busy"));
    save.click();
    assertEquals(submits, 0);
    show(false, false);
    save.click();
    assertEquals(submits, 1);
  }));

for (const Field of [CheckboxField, SwitchField]) {
  it(
    Field.name + " connects its label and reports both native and boolean changes",
    () =>
      withControls((host, render) => {
        const changes: boolean[] = [];
        const values: boolean[] = [];
        render(
          <Field
            label="Updates"
            description="Daily summary"
            onChange={(event) => changes.push(event.currentTarget.checked)}
            onCheckedChange={(value) => values.push(value)}
          />,
        );
        const label = host.querySelector("label")!;
        const input = host.querySelector("input")!;
        assert(label.control === input);
        label.click();
        assert(input.checked);
        label.click();
        assert(!input.checked);
        assertEquals(changes, [true, false]);
        assertEquals(values, [true, false]);
      }),
  );
}

it("keeps radio labels distinct and sends the selected value with an icon input", () =>
  withControls((host, render) => {
    render(
      <form>
        <RadioGroup>
          <RadioField id="local" label="Local" name="scope" value="local" defaultChecked />
          <RadioField label="Shared" name="scope" value="shared" />
        </RadioGroup>
        <Input icon={<span>?</span>} name="query" defaultValue="guide" />
      </form>,
    );
    const labels = host.querySelectorAll("label");
    assertEquals(labels[0]!.htmlFor, "local");
    assert(labels[1]!.htmlFor && labels[1]!.htmlFor !== "local");
    labels[1]!.click();
    const data = new document.defaultView!.FormData(host.querySelector("form")!);
    assertEquals(data.getAll("scope"), ["shared"]);
    assertEquals(data.get("query"), "guide");
  }));

it("passes fractional slider changes as numbers and leaves controlled values with the parent", () =>
  withControls((host, render) => {
    const changes: number[] = [];
    const show = (value: number) =>
      render(
        <Slider value={value} min={-2} max={2} step={0.5} onValueChange={(n) => changes.push(n)} />,
      );
    show(0);
    const input = host.querySelector("input")!;
    const setter = Object.getOwnPropertyDescriptor(
      document.defaultView!.HTMLInputElement.prototype,
      "value",
    )!
      .set!;
    setter.call(input, "-1.5");
    input.dispatchEvent(new document.defaultView!.Event("input", { bubbles: true }));
    assertEquals(changes, [-1.5]);
    assertEquals(input.value, "0");
    show(-1.5);
    assertEquals(input.value, "-1.5");
  }));

it("changes uncontrolled toggles only when the click was accepted", () =>
  withControls((host, render) => {
    const changes: boolean[] = [];
    const show = (cancel: boolean) =>
      render(
        <Toggle
          defaultPressed
          onClick={(event) => {
            if (cancel) event.preventDefault();
          }}
          onPressedChange={(next) => changes.push(next)}
        >
          Pin
        </Toggle>,
      );
    show(true);
    const button = host.querySelector("button")!;
    flushSync(() => button.click());
    assertEquals(button.getAttribute("aria-pressed"), "true");
    assertEquals(changes, []);
    show(false);
    flushSync(() => button.click());
    assertEquals(button.getAttribute("aria-pressed"), "false");
    assertEquals(changes, [false]);
  }));

it("requests a controlled toggle change without taking ownership", () =>
  withControls((host, render) => {
    const changes: boolean[] = [];
    const show = (pressed: boolean) =>
      render(<Toggle pressed={pressed} onPressedChange={(next) => changes.push(next)}>Pin</Toggle>);
    show(false);
    const button = host.querySelector("button")!;
    flushSync(() => button.click());
    assertEquals(changes, [true]);
    assertEquals(button.getAttribute("aria-pressed"), "false");
    show(true);
    assertEquals(button.getAttribute("aria-pressed"), "true");
  }));
