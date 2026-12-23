// Some Node hosts load the entry file with require(), which cannot load server.mjs directly.
import('./server.mjs').catch(e => { console.error(e); process.exit(1); });
