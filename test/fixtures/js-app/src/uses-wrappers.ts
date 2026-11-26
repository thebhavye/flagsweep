import { Utils, deep, valueOf } from './wrappers';

export const a = Utils.isOn('wrapped_flag');
export const b = valueOf('wrapped_value');
export const c = deep('deep_flag');

// Same method name, different object: not a flag read.
const other = { isOn(x: string) { return x.length > 0; } };
export const d = other.isOn('not_a_flag_either');
