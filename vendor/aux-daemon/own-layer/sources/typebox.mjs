// TypeBox's schema builders, by the names Aux's tools use.
import {Array as arrayOf, Boolean as booleanOf, Integer, Literal, Number as numberOf, Object as objectOf, Omit, Optional, String as stringOf, Union, Unsafe} from 'typebox';

export const typebox = Object.freeze({Object: objectOf, String: stringOf, Number: numberOf, Boolean: booleanOf, Integer, Array: arrayOf, Optional, Union, Literal, Omit, Unsafe});
// TypeBox's own namespace, as Aux's source (apps/daemon) imports it.
export {Type} from 'typebox';
