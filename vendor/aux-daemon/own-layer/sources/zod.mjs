// zod's builders, as `z` and by name: every member Aux's daemon modules and Aux's source (apps/daemon) call. A member
// left out fails at once in the own-layer test and the build; the locale tables of the whole package are not carried.
import {ZodError, ZodObject, ZodString, ZodType, array, boolean, coerce, custom, discriminatedUnion, email, enum as enumOf, fromJSONSchema, iso, literal, looseObject, null as nullOf,
  number, object, partialRecord, preprocess, record, strictObject, string, toJSONSchema, union, unknown, url, uuid} from 'zod';

export const z = Object.freeze({object, string, number, boolean, record, partialRecord, enum: enumOf, array, literal, unknown, null: nullOf, custom, discriminatedUnion, union, looseObject,
  strictObject, url, email, uuid, iso, coerce, preprocess, fromJSONSchema, toJSONSchema, ZodError, ZodObject, ZodString, ZodType});
export {ZodError};
