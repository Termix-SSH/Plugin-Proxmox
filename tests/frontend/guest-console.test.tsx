import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const inlineViewProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("@termix-ssh/plugin-sdk/frontend", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@termix-ssh/plugin-sdk/ui", () => ({
  Button: ({ children }: { children?: unknown }) => (
    <button>{children as never}</button>
  ),
  InlineView: (props: Record<string, unknown>) => {
    inlineViewProps.push(props);
    return <div>{props.children as never}</div>;
  },
  LoadingState: () => null,
  ToolbarBand: ({ children }: { children?: unknown }) => (
    <div>{children as never}</div>
  ),
  isElectron: () => false,
  pluginWsUrl: vi.fn(async () => null),
  resolveConnectionOrigin: vi.fn(async () => "local"),
}));

import { GuestConsole } from "../../src/frontend/guests/GuestConsole";

describe("GuestConsole", () => {
  it("renders inside a bare, non-scrolling InlineView so the display container fills height", () => {
    inlineViewProps.length = 0;
    render(
      <GuestConsole
        hostId={1}
        vmid={100}
        name="win10"
        kind="vnc"
        onClose={vi.fn()}
      />,
    );
    expect(inlineViewProps).toHaveLength(1);
    expect(inlineViewProps[0].scroll).toBe(false);
    expect(inlineViewProps[0].bare).toBe(true);
  });
});
