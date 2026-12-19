import { createSession } from './docs/oc/examples/oc-client.mjs';

const secret = process.env.OC_INTEGRATION_SECRET;

if (!secret) {
  console.error('OC_INTEGRATION_SECRET is missing from .env');
  process.exit(1);
}

const result = await createSession(
  {
    baseUrl: 'http://localhost:6100',
    secret
  },
  {
    purchaseId: 'OC-GMAIL-TEST-002',
    quoteId: 'quote_2f03dd140c8fe4b90754aab8',
    amountPaise: 100,
    currency: 'INR',
    category: 'digital_presence',
    service: 'Digital Presence Test',
    returnUrl: 'https://officialcreations.online',
    businessName: 'Official Creations',
    customer: {
      name: 'OC Test Customer',
      email: 'test@example.com',
      phone: '+919000000000'
    }
  }
);

console.log('HTTP Status:', result.status);
console.log(JSON.stringify(result.data, null, 2));
