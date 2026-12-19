import { createSession } from './docs/oc/examples/oc-client.mjs';

const result = await createSession(
  {
    baseUrl: 'http://localhost:7000',
    secret: process.env.OC_INTEGRATION_SECRET
  },
  {
    purchaseId: 'OC-2026-000001',
    category: 'digital_presence',
    service: 'Digital Presence Test',
    amountPaise: 100,
    currency: 'INR',
    returnUrl: 'https://officialcreations.online',
    quoteId: 'quote_b5ed8c6da334ef916a7a05c2',
    customer: {
      name: 'OC Test Customer',
      email: 'test@example.com',
      phone: '+919000000000'
    }
  }
);

console.log(JSON.stringify(result, null, 2));