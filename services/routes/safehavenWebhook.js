const express = require('express');
const crypto = require('crypto');
const { ethers } = require('ethers');
const router = express.Router();

const USSD_ABI = [
  'function mintWithReserve(address userWallet, uint256 amount, bytes32 fiatRef) external',
  'function redeemToTreasury(address userWallet, address treasuryDestination, uint256 amount, bytes32 payoutRef) external'
];

const ERC20_ABI = [
  'function approve(address spender, uint256 amount) external returns (bool)'
];

function verifySafeHavenSignature(req) {
  const signature = req.headers['x-safehaven-signature'];
  const secret = process.env.SAFEHAVEN_WEBHOOK_SECRET;
  if (!secret || !signature) return false;

  const computed = crypto
    .createHmac('sha512', secret)
    .update(JSON.stringify(req.body))
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(computed));
}

router.post('/deposit', async (req, res) => {
  try {
    if (!verifySafeHavenSignature(req)) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const { type, data } = req.body;
    if (type !== 'virtualAccount.transfer' && type !== 'transfer.incoming') {
      return res.status(200).json({ received: true });
    }

    const paymentReference = data.paymentReference || data.sessionId;
    const virtualAccountNumber = data.creditAccountNumber;
    const amountNaira = Number(data.amount);

    if (!paymentReference || !virtualAccountNumber || amountNaira <= 0) {
      return res.status(400).json({ error: 'Incomplete deposit payload' });
    }

    const supabase = req.app.get('supabase');

    const { data: wallet, error: walletErr } = await supabase
      .from('wallets')
      .select('user_id, evm_address')
      .eq('virtual_account_number', virtualAccountNumber)
      .single();

    if (walletErr || !wallet) {
      return res.status(404).json({ error: 'Virtual account not mapped' });
    }

    const nairaPerUsd = Number(process.env.NAIRA_PER_USD_BUY_RATE || 1600);
    const netUsdc = Number((amountNaira / nairaPerUsd).toFixed(6));
    const amountUnits = ethers.parseUnits(netUsdc.toString(), 6);

    const { data: creditResult, error: creditErr } = await supabase.rpc('atomic_credit_ussd', {
      p_user_id: wallet.user_id,
      p_amount_usdc: netUsdc,
      p_idempotency_key: paymentReference,
      p_metadata: {
        amount_naira: amountNaira,
        fx_rate: nairaPerUsd,
        virtual_account: virtualAccountNumber
      }
    });

    if (creditErr) throw creditErr;
    if (creditResult?.status === 'duplicate_blocked') {
      return res.status(200).json({ status: 'already_processed', paymentReference });
    }

    const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC_URL);
    const relayer = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider);
    const usdc = new ethers.Contract(process.env.USDC_TOKEN_ADDRESS, ERC20_ABI, relayer);
    const ussd = new ethers.Contract(process.env.USSD_TOKEN_ADDRESS, USSD_ABI, relayer);

    const fiatRefBytes32 = ethers.id(paymentReference);
    await (await usdc.approve(process.env.USSD_TOKEN_ADDRESS, amountUnits)).wait();
    const mintTx = await ussd.mintWithReserve(wallet.evm_address, amountUnits, fiatRefBytes32);
    await mintTx.wait();

    return res.status(200).json({
      status: 'credited_and_minted',
      txHash: mintTx.hash,
      amountUsdc: netUsdc
    });
  } catch (err) {
    console.error('Safe Haven deposit webhook error:', err.message);
    return res.status(500).json({ error: 'Internal settlement error' });
  }
});

module.exports = router;
