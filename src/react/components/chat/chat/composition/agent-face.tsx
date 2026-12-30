/**
 * Agent Face — the mark an agent without a picture wears: a dot face on a
 * tile colour, picked from its name. The same drawings and picking as
 * Veryfront Studio's `AgentFace`, so an agent looks the same in Studio and in
 * a deployed app's chat.
 *
 * @module react/components/chat/composition/agent-face
 */

import * as React from "react";

/** A dot of a face: white, one of its two dark eyes, or none. */
type FaceDot = "dot" | "eye" | null;

interface Face {
  id: string;
  rows: readonly (readonly FaceDot[])[];
  /** Its feet are heavy, so it is drawn a little above the centre. */
  isRaised: boolean;
}

/** A face from its rows: `.` nothing, `o` a white dot, `x` an eye. */
function face(id: string, rows: readonly string[], isRaised = false): Face {
  const dotOf = (mark: string): FaceDot => mark === "x" ? "eye" : mark === "o" ? "dot" : null;
  return { id, rows: rows.map((row) => Array.from(row, dotOf)), isRaised };
}

/**
 * The faces, as Studio draws them. Never rename an id: the id decides who
 * wears a face, so a new face moves only the agents that take it.
 */
const AGENT_FACES: readonly Face[] = [
  face("round", [".oo.", "oxxo", "oooo", ".oo."]),
  face("cat", ["o..o", "oxxo", "oooo", ".oo."]),
  face("wide", [".oo.", "xoox", "oooo", ".oo."]),
  face("horns", ["o..o", "oxxo", ".oo.", "oooo"], true),
  face("bell", [".oo.", ".oo.", "xoox", "oooo"], true),
  face("walker", [".oo.", "oxxo", ".oo.", "oooo"], true),
  face("box", [".xx.", "oooo", "o..o", "oooo"], true),
  face("tower", [".xx.", "oooo", ".oo.", "oooo"]),
];

/**
 * The tile colours an agent wears, with Studio's tile numbers: purple, green,
 * orange, blue, pink, teal, red, sky.
 */
const AGENT_TILES: readonly { id: string; color: string }[] = [
  { id: "0", color: "#721AE5" },
  { id: "15", color: "#3FC068" },
  { id: "9", color: "#FC8F5D" },
  { id: "3", color: "#3D64FD" },
  { id: "10", color: "#E066B2" },
  { id: "7", color: "#45B9BB" },
  { id: "8", color: "#DA5D5D" },
  { id: "4", color: "#06ACFF" },
];

/** FNV-1a, then murmur3's finalizer, so names a letter apart score nothing alike. */
function mixedHash(text: string): number {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

/** The option that scores highest for a key, the same every time. */
function pickFor<T extends { id: string }>(key: string, options: readonly T[]): T {
  const scoreOf = (option: T) => mixedHash(`${key}:${option.id}`);
  return options.reduce((best, option) => scoreOf(option) > scoreOf(best) ? option : best);
}

/** The face and tile colour an agent's name picks, each on its own. */
function agentMarkOf(name: string): { shape: Face; color: string } {
  const key = name.trim();
  return {
    shape: pickFor(`face:${key}`, AGENT_FACES),
    color: pickFor(`tile:${key}`, AGENT_TILES).color,
  };
}

/** The face's grid in a 32 box. */
const FACE_PITCH = 4.64;
const FACE_DOT_RADIUS = 1.71;
const FACE_RAISE = 0.67;

// Inline, so a parent's descendant `svg` size selector cannot override it.
const FILL_BOX: React.CSSProperties = { width: "100%", height: "100%", display: "block" };

/** Props accepted by agent face. */
export interface AgentFaceProps {
  name: string;
  className?: string;
}

/** Render an agent's dot face on its tile colour. It fills its box. */
export function AgentFace({ name, className }: AgentFaceProps): React.ReactElement {
  const { shape, color } = agentMarkOf(name);
  const centre = 16 - (shape.isRaised ? FACE_RAISE : 0);
  return (
    <svg
      data-agent-face={shape.id}
      aria-hidden="true"
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      style={FILL_BOX}
    >
      <circle cx="16" cy="16" r="16" fill={color} />
      {shape.rows.flatMap((dots, row) =>
        dots.map((dot, column) =>
          dot
            ? (
              <circle
                key={`${row}-${column}`}
                data-dot={dot}
                cx={16 + (column - 1.5) * FACE_PITCH}
                cy={centre + (row - 1.5) * FACE_PITCH}
                r={FACE_DOT_RADIUS}
                fill={dot === "eye" ? "#000000" : "#FFFFFF"}
              />
            )
            : null
        )
      )}
    </svg>
  );
}
