import { takePageKey } from "./page-key";

// Imported before the router, which reads the address as soon as it is made.
takePageKey();
