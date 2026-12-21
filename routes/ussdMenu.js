const express = require('express');
const bcrypt = require('bcryptjs');
const { executeNameLockedPayout } = require('../services/safehavenService');
const router = express.Router();

router.post('/', async (req, res) => {
  res.set('Content-Type', 'text/plain');
  const { sessionId, phoneNumber, text } = req.body;
  const supabase = req.app.get('supabase');

  try {
    const inputs = (text || '').split('*').filter(Boolean);

    const { data: user } = await supabase
      .from('users')
      .select('id, full_name, pin_hash, kyc_verified, wallets(ussd_balance, virtual_account_number)')
      .eq('phone_number', phoneNumber)
      .maybeSingle();

    if (inputs.length === 0) {
      if (!user) {
        return res.send('CON Welcome to USSD Dollar ($USSD)\n1. Create Dollar Wallet (Set 4-Digit PIN)');
      }
      const bal = Number(user.wallets?.ussd_balance || 0).toFixed(2);
      return res.send(
        `CON USSD Dollar ($USSD)\nBal: $${bal}\n1. Fund Wallet (Naira -> $USSD)\n2. Send $USSD (P2P)\n3. Withdraw to Bank (Name-Locked)\n4. Account & Limits`
      );
    }

    if (user && inputs[0] === '1') {
      const va = user.wallets?.virtual_account_number || 'Pending Safe Haven Activation';
      const rate = process.env.NAIRA_PER_USD_BUY_RATE || '1600';
      return res.send(
        `END Fund $USSD Wallet:\nTransfer Naira to:\nBank: Safe Haven MFB\nAcct: ${va}\nName: ${user.full_name}\nRate: N${rate} = $1.00\nCredits automatically.`
      );
    }

    if (user && inputs[0] === '3') {
      if (!user.kyc_verified) {
        return res.send('END KYC Required: Verify your NIN/BVN before withdrawing to a bank account.');
      }
      if (inputs.length === 1) {
        return res.send('CON Enter USD amount to withdraw (e.g. 10):');
      }
      if (inputs.length === 2) {
        return res.send('CON Enter Destination Bank Code (e.g. 058 for GTBank, 044 for Access, 090286 for Safe Haven):');
      }
      if (inputs.length === 3) {
        return res.send('CON Enter your 10-digit Bank Account Number (must match your NIN/BVN name):');
      }
      if (inputs.length === 4) {
        return res.send(`CON Confirm withdrawal of $${inputs[1]} to Acct ${inputs[3]}.\nEnter 4-digit PIN:`);
      }

      if (inputs.length === 5) {
        const amountUsd = Number(inputs[1]);
        const bankCode = inputs[2];
        const acctNumber = inputs[3];
        const pin = inputs[4];

        if (isNaN(amountUsd) || amountUsd < 1) {
          return res.send('END Invalid amount. Minimum withdrawal is $1.00.');
        }

        const pinValid = await bcrypt.compare(pin, user.pin_hash);
        if (!pinValid) {
          return res.send('END Incorrect PIN. Transaction cancelled.');
        }

        const idempotencyKey = `PAYOUT_${sessionId}_${user.id}`;
        const nairaSellRate = Number(process.env.NAIRA_PER_USD_SELL_RATE || 1585);
        const amountNaira = Math.floor(amountUsd * nairaSellRate);

        const { data: debitRes, error: debitErr } = await supabase.rpc('atomic_debit_ussd', {
          p_user_id: user.id,
          p_amount_usdc: amountUsd,
          p_idempotency_key: idempotencyKey,
          p_tx_type: 'bank_payout',
          p_metadata: { bankCode, acctNumber, amountNaira }
        });

        if (debitErr) {
          if (debitErr.message.includes('INSUFFICIENT_BALANCE')) {
            return res.send('END Insufficient $USSD balance.');
          }
          throw debitErr;
        }

        if (debitRes?.status === 'duplicate_blocked') {
          return res.send('END Transaction already processing. Please check SMS confirmation.');
        }

        try {
          await executeNameLockedPayout({
            supabase,
            userId: user.id,
            verifiedLegalName: user.full_name,
            destinationBankCode: bankCode,
            destinationAccountNumber: acctNumber,
            amountNaira,
            idempotencyKey
          });

          return res.send(`END Success! $${amountUsd.toFixed(2)} (N${amountNaira.toLocaleString()}) sent to ${acctNumber}.`);
        } catch (payoutErr) {
          await supabase.rpc('atomic_credit_ussd', {
            p_user_id: user.id,
            p_amount_usdc: amountUsd,
            p_idempotency_key: `REFUND_${idempotencyKey}`,
            p_metadata: { reason: payoutErr.message }
          });

          return res.send(`END Payout Blocked: ${payoutErr.message.replace('SECURITY_BLOCK: ', '')}`);
        }
      }
    }

    return res.send('END Invalid option. Dial *384*51117# again.');
  } catch (err) {
    console.error('USSD Menu Error:', err.message);
    return res.send('END Temporary service error. Your balance is safe.');
  }
});

module.exports = router;
