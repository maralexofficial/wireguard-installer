'use strict';
// tests/json_field.js - one field out of a JSON body (test helper).
// Usage: node tests/json_field.js '<json>' <field>
// Prints the field as a string; arrays print one item per line.
// A script FILE, not `node -e`, for the same reason as
// tests/totp_code.js (the non-root CI sim).
const body = JSON.parse(process.argv[2]);
const value = body[process.argv[3]];
if (Array.isArray(value)) console.log(value.join('\n'));
else console.log(value === undefined ? '' : String(value));
