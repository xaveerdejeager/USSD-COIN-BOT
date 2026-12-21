const axios = require('axios');

const SAFEHAVEN_BASE_URL = process.env.SAFEHAVEN_BASE_URL || 'https://safehavenmfb.com';
const SAFEHAVEN_CLIENT_ID = process.env.SAFEHAVEN_CLIENT_ID;
const SAFEHAVEN_CLIENT_ASSERTION = process.env.SAFEHAVEN_CLIENT_ASSERTION;
const SAFEHAVEN_SETTLEMENT_ACCOUNT = process.env.SAFEHAVEN_SETTLEMENT_ACCOUNT;

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 30000) {
    return cachedToken;
  }
  const params = new URLSearchParams();
  params.append('grant_type', 'client_credentials');
  params.append('client_id', SAFEHAVEN_CLIENT_ID);
  params.append('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
  params.append('client_assertion', SAFEHAVEN_CLIENT_ASSERTION);

  const { data } = await axios.post(`${SAFEHAVEN_BASE_URL}/oauth2/token`, params, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  });

  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in || 2400) * 1000;
  return cachedToken;
}

function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .split(/\s+/)
    .filter(Boolean);
}

function namesMatch(verifiedLegalName, bankAccountName) {
  const verifiedTokens = normalizeName(verifiedLegalName);
  const bankTokens = new Set(normalizeName(bankAccountName));
  if (verifiedTokens.length < 2) return false;
  const matchedCount = verifiedTokens.filter((token) => bankTokens.has(token)).length;
  return matchedCount >= 2;
}

async function createUserVirtualAccount({ userId, firstName, lastName, phoneNumber, email, bvnOrNin }) {
  const token = await getAccessToken();
  const externalReference = `USSD_VA_${userId}_${Date.now()}`;

  const payload = {
    accountName: `${firstName} ${lastName}`.trim(),
    validFor: 0,
    settlementAccount: {
      bankCode: '090286',
      accountNumber: SAFEHAVEN_SETTLEMENT_ACCOUNT
    },
    amountControl: 'Open',
    bvn: bvnOrNin,
    externalReference,
    metadata: { userId, phoneNumber, email }
  };

  const { data } = await axios.post(`${SAFEHAVEN_BASE_URL}/virtual-accounts`, payload, {
    headers: {
      Authorization: `Bearer ${token}`,
      ClientID: SAFEHAVEN_CLIENT_ID,
      'Content-Type': 'application/json'
    }
  });

  return data.data;
}

async function executeNameLockedPayout({
  supabase,
  userId,
  verifiedLegalName,
  destinationBankCode,
  destinationAccountNumber,
  amountNaira,
  idempotencyKey
}) {
  const { data: existingTx } = await supabase
    .from('transactions')
    .select('id, status')
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (existingTx) {
    return { status: 'duplicate_blocked', transaction: existingTx };
  }

  const token = await getAccessToken();

  const enquiryRes = await axios.post(
    `${SAFEHAVEN_BASE_URL}/transfers/name-enquiry`,
    {
      bankCode: destinationBankCode,
      accountNumber: destinationAccountNumber
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        ClientID: SAFEHAVEN_CLIENT_ID,
        'Content-Type': 'application/json'
      }
    }
  );

  const bankAccountName = enquiryRes.data?.data?.accountName;
  const sessionId = enquiryRes.data?.data?.sessionId;

  if (!namesMatch(verifiedLegalName, bankAccountName)) {
    throw new Error(
      `SECURITY_BLOCK: Bank account name (${bankAccountName}) does not match verified identity (${verifiedLegalName}).`
    );
  }

  const transferRes = await axios.post(
    `${SAFEHAVEN_BASE_URL}/transfers`,
    {
      nameEnquiryReference: sessionId,
      debitAccountNumber: SAFEHAVEN_SETTLEMENT_ACCOUNT,
      beneficiaryBankCode: destinationBankCode,
      beneficiaryAccountNumber: destinationAccountNumber,
      amount: Number(amountNaira),
      saveBeneficiary: false,
      narration: `USSD Dollar Payout - ${idempotencyKey}`,
      paymentReference: idempotencyKey
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        ClientID: SAFEHAVEN_CLIENT_ID,
        'Content-Type': 'application/json'
      }
    }
  );

  return transferRes.data;
}

module.exports = {
  getAccessToken,
  createUserVirtualAccount,
  executeNameLockedPayout
};
