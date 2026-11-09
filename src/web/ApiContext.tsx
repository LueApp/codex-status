import { createContext, useContext } from 'react';
import { api, request, connectionScope, isLocalConnection } from './transport.js';
import type { ApiClient } from './api-client.js';

const ApiContext = createContext<ApiClient>({
  api,
  request,
  connectionScope,
  isLocalConnection,
  isAvailable: () => true,
});
export const ApiProvider = ApiContext.Provider;
export const useApiClient = () => useContext(ApiContext);
