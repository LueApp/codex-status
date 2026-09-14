import { Store } from '../src/server/store.js';
import { seedDemo } from '../src/server/demo-data.js';
const store = new Store(process.env.DB_PATH ?? './data/dashboard.sqlite');
seedDemo(store);
store.close();
console.log(
  'Five labeled demo tasks seeded. ENABLE_DEMO=1 in the backend enables simulated heartbeats.',
);
