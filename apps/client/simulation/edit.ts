/**
 * The editing half of a plan step (type / erase / move), shared by the virtual-time world and the real-WebSocket
 * chaos run so both drive the REAL binding the same way. Positions are fractions of the current length, resolved here.
 */
import { cpLength } from '../src/binding.js';
import type { EditorController } from '../src/controller.js';
import type { SimTextarea } from '../test/sim.js';
import type { Step } from './plan.js';

export interface Editor {
  ta: SimTextarea;
  ctrl: EditorController;
}

/** Runs `s` if it is an editing step. Returns false (and does nothing) for any other kind. */
export function applyEditStep(c: Editor, s: Step): boolean {
  switch (s.kind) {
    case 'type': {
      const len = cpLength(c.ta.value);
      c.ta.selectCp(Math.min(len, Math.floor(s.at * (len + 1))));
      if (s.text === '\n') c.ta.enter();
      else if (cpLength(s.text) === 1) c.ta.type(s.text);
      else c.ta.paste(s.text);
      return true;
    }
    case 'erase': {
      const len = cpLength(c.ta.value);
      if (len === 0) return true;
      const p = Math.min(len, Math.floor(s.at * (len + 1)));
      if (s.len === 1 && s.mode === 'backspace') {
        c.ta.selectCp(p);
        c.ta.backspace();
      } else if (s.len === 1 && s.mode === 'forward') {
        c.ta.selectCp(p);
        c.ta.deleteForward();
      } else {
        const a = Math.min(p, len - 1);
        c.ta.selectCp(a, Math.min(len, a + s.len));
        if (s.mode === 'cut') c.ta.cut();
        else if (s.mode === 'forward') c.ta.deleteForward();
        else c.ta.backspace();
      }
      return true;
    }
    case 'move': {
      const len = cpLength(c.ta.value);
      const a = Math.min(len, Math.floor(s.at * (len + 1)));
      c.ta.selectCp(a, Math.min(len, a + s.len));
      c.ctrl.selectionChanged({ ...c.ta.sel });
      return true;
    }
    default:
      return false;
  }
}
