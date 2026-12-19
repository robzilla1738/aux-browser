import {DaemonError} from '../errors.ts';
import type {RouteHandler} from './index.ts';

export const notOffered: RouteHandler = () => {
  throw new DaemonError('NOT_FOUND', 'API not found');
};
