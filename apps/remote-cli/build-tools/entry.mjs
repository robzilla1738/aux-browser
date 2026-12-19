// Node's single executable starts the CommonJS bundle with the executable
// path in both argv[0] and argv[1]. The portable ESM file starts itself.
import { run } from '../aux.mjs';
run(process.argv.slice(2));
