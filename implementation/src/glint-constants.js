// The constants of the Glint parts of the Glint core: the kinds, the codes
// and the sizes that this JavaScript passes to the core and reads from it.
// The core build writes them from the parts (core/build/
// glint-core.constants.js, `deno task core`); `deno task core:check` fails
// when that file differs from the parts.
import { constants } from "../core/build/glint-core.constants.js";

// The value of the constant `name`. An unknown name throws: a constant that
// a part does not define and mark (; host ;) has no value here.
export function glintConstant(name) {
  const value = constants[name];
  if (value === undefined) {
    throw new Error(`The Glint core defines no host constant ${name}; define it as an upper-case i32 global of the part that owns it, marked (; host ;), and run deno task core`);
  }
  return value;
}
