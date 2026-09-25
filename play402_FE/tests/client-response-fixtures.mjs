import { queryRequest, querySetup } from './mock-query-fixtures.mjs';
import { scope } from './mock-fixtures.mjs';

export { queryRequest, scope };
export const responseSetup = () => {
  const setup = querySetup();
  const request = queryRequest();
  const page = setup.query.read(scope, request);
  return { ...setup, request, page };
};
export const clone = (value) => JSON.parse(JSON.stringify(value));
export const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
