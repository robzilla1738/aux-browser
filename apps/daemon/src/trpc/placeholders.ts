// Procedures the contract names that Aux's own daemon does not serve yet. Each answers on the right
// path, with the right kind and HTTP mount, and says it is not built: a client sees one API whose
// unbuilt parts fail the same clear way, and the contract runner counts them.
import {TRPCError, type AnyProcedure} from '@trpc/server';
import {PROCEDURES} from '../contract/table.gen.ts';
import type {Core} from './core.ts';

export type ProcedureRecord = {[name: string]: AnyProcedure | ProcedureRecord};

const placeholders = new WeakSet<object>();
export const isPlaceholder = (procedure: object) => placeholders.has(procedure);

export const isProcedure = (value: AnyProcedure | ProcedureRecord): value is AnyProcedure => typeof value === 'function' && '_def' in value;

/** Root namespace names, in the contract's order. */
export const ROOTS: readonly string[] = [...new Set(Object.keys(PROCEDURES).map(path => path.split('.')[0]!))];

function placeholder(core: Core, path: string): AnyProcedure {
  const [kind, method, route] = PROCEDURES[path]!;
  const base = method && route ? core.publicProcedure.meta({method, path: route}) : core.publicProcedure;
  const refuse = () => {
    throw new TRPCError({code: 'NOT_IMPLEMENTED', message: `${path} is not built in Aux's own daemon yet.`});
  };
  const procedure = kind === 'q' ? base.query(refuse) : base.mutation(refuse);
  placeholders.add(procedure);
  return procedure;
}

/** `built` laid over a placeholder for every procedure of `root` the contract names. A built procedure must be one the
 * contract names, of the same kind and with the same HTTP mount, or the namespace does not load. */
export function complete(core: Core, root: string, built: ProcedureRecord): ProcedureRecord {
  const record: ProcedureRecord = {};
  for (const path of Object.keys(PROCEDURES)) {
    const parts = path.split('.');
    if (parts[0] !== root) continue;
    let target = record, source: ProcedureRecord | undefined = built;
    for (const part of parts.slice(1, -1)) {
      target = (target[part] ??= {}) as ProcedureRecord;
      const next: AnyProcedure | ProcedureRecord | undefined = source?.[part];
      source = next && !isProcedure(next) ? next : undefined;
    }
    const name = parts.at(-1)!, own = source?.[name];
    if (own && isProcedure(own)) {
      const [kind, method, route] = PROCEDURES[path]!, meta = own._def.meta as {method?: string; path?: string} | undefined;
      if (own._def.type !== (kind === 'q' ? 'query' : 'mutation')) throw Error(`${path} is a ${own._def.type}; the contract says ${kind === 'q' ? 'query' : 'mutation'}`);
      if ((meta?.method ?? undefined) !== method || (meta?.path ?? undefined) !== route) throw Error(`${path} must keep the contract's HTTP mount`);
      target[name] = own;
    } else target[name] = placeholder(core, path);
  }
  const unknown = leafPaths(built, `${root}.`).filter(path => !PROCEDURES[path]);
  if (unknown.length) throw Error(`Not in the contract: ${unknown.join(', ')}`);
  return record;
}

export const leafPaths = (record: ProcedureRecord, prefix = ''): string[] =>
  Object.entries(record).flatMap(([name, value]) => isProcedure(value) ? [prefix + name] : leafPaths(value, `${prefix}${name}.`));
