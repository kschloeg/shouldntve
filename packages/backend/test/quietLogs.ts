// Keeps log lines out of the test output. Tests that check them replace this.
import { sink } from '../lib/utils/log';

sink.write = () => {};
