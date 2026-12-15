import { InMemoryStore } from '../src/store.js';
import { storeContract } from './store.contract.js';

storeContract('InMemoryStore', () => new InMemoryStore());
