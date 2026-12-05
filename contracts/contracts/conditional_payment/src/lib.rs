#![no_std]
//! ConditionalPayment — holds funds on-chain and releases them when an
//! authorised oracle confirms a condition (delivery, KYC approval, etc.).
//! Used by the Cascade Network SDK for aid disbursement and trade finance flows.
//!
//! Funds are held in the contract itself: `deposit` pulls SAC tokens from the
//! payer, and every terminal state (`Released`, `Refunded`, `Cancelled`)
//! transfers them back out — release to the payee, otherwise to the payer.
// Soroban entry points legitimately carry all parties plus the token address.
#![allow(clippy::too_many_arguments)]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token::Client as TokenClient, Address, Env,
    String,
};

#[contracttype]
#[derive(Clone, PartialEq, Debug)]
pub enum PaymentStatus {
    Pending,
    Released,
    Refunded,
    Cancelled,
}

#[contracttype]
#[derive(Clone)]
pub struct ConditionalPayment {
    pub payer: Address,
    pub payee: Address,
    pub oracle: Address, // authorised condition confirmer
    pub token: Address,  // SAC token contract address
    pub amount: i128,
    pub condition_id: String, // external reference (invoice ID, KYC ref, etc.)
    pub timeout_ledger: u32,
    pub status: PaymentStatus,
}

#[contracttype]
pub enum Key {
    Payment(u64),
    Counter,
}

#[contract]
pub struct ConditionalPaymentContract;

#[contractimpl]
impl ConditionalPaymentContract {
    /// Deposit funds. Payer must authorise.
    /// Transfers `amount` of `token` from the payer into the contract.
    pub fn deposit(
        env: Env,
        payer: Address,
        payee: Address,
        oracle: Address,
        token: Address,
        amount: i128,
        condition_id: String,
        timeout_ledgers: u32,
    ) -> u64 {
        payer.require_auth();
        assert!(amount > 0, "amount must be positive");
        assert!(timeout_ledgers > 0, "timeout must be positive");

        let id: u64 = env.storage().instance().get(&Key::Counter).unwrap_or(0u64) + 1;
        env.storage().instance().set(&Key::Counter, &id);

        let payment = ConditionalPayment {
            payer: payer.clone(),
            payee,
            oracle,
            token: token.clone(),
            amount,
            condition_id: condition_id.clone(),
            timeout_ledger: env.ledger().sequence() + timeout_ledgers,
            status: PaymentStatus::Pending,
        };

        // Pull funds from the payer into the contract before recording state.
        let contract = env.current_contract_address();
        TokenClient::new(&env, &token).transfer(&payer, &contract, &amount);

        env.storage().persistent().set(&Key::Payment(id), &payment);
        env.events()
            .publish((symbol_short!("deposit"), id), (amount, condition_id));
        id
    }

    /// Oracle confirms the condition — releases funds to payee.
    pub fn confirm(env: Env, id: u64) {
        let mut payment: ConditionalPayment = env
            .storage()
            .persistent()
            .get(&Key::Payment(id))
            .expect("payment not found");

        payment.oracle.require_auth();
        assert!(payment.status == PaymentStatus::Pending, "not pending");
        assert!(
            env.ledger().sequence() < payment.timeout_ledger,
            "payment has timed out"
        );

        let payee = payment.payee.clone();
        Self::settle(&env, &mut payment, PaymentStatus::Released, payee);
        env.storage().persistent().set(&Key::Payment(id), &payment);
        env.events()
            .publish((symbol_short!("release"), id), payment.amount);
    }

    /// Refund to payer after timeout. Anyone can trigger after timeout.
    pub fn timeout_refund(env: Env, id: u64) {
        let mut payment: ConditionalPayment = env
            .storage()
            .persistent()
            .get(&Key::Payment(id))
            .expect("payment not found");

        assert!(payment.status == PaymentStatus::Pending, "not pending");
        assert!(
            env.ledger().sequence() >= payment.timeout_ledger,
            "timeout not reached yet"
        );

        let payer = payment.payer.clone();
        Self::settle(&env, &mut payment, PaymentStatus::Refunded, payer);
        env.storage().persistent().set(&Key::Payment(id), &payment);
        env.events()
            .publish((symbol_short!("refund"), id), payment.amount);
    }

    /// Cancel before timeout. Only payer can cancel; funds return to the payer.
    pub fn cancel(env: Env, id: u64) {
        let mut payment: ConditionalPayment = env
            .storage()
            .persistent()
            .get(&Key::Payment(id))
            .expect("payment not found");

        payment.payer.require_auth();
        assert!(payment.status == PaymentStatus::Pending, "not pending");
        assert!(
            env.ledger().sequence() < payment.timeout_ledger,
            "cannot cancel after timeout — use timeout_refund"
        );

        let payer = payment.payer.clone();
        Self::settle(&env, &mut payment, PaymentStatus::Cancelled, payer);
        env.storage().persistent().set(&Key::Payment(id), &payment);
        env.events()
            .publish((symbol_short!("cancel"), id), payment.amount);
    }

    pub fn get(env: Env, id: u64) -> ConditionalPayment {
        env.storage()
            .persistent()
            .get(&Key::Payment(id))
            .expect("not found")
    }

    pub fn status(env: Env, id: u64) -> PaymentStatus {
        let p: ConditionalPayment = env
            .storage()
            .persistent()
            .get(&Key::Payment(id))
            .expect("not found");
        p.status
    }

    /// Mark a payment terminal and move its tokens to `recipient`.
    fn settle(
        env: &Env,
        payment: &mut ConditionalPayment,
        status: PaymentStatus,
        recipient: Address,
    ) {
        let contract = env.current_contract_address();
        TokenClient::new(env, &payment.token).transfer(&contract, &recipient, &payment.amount);
        payment.status = status;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token::{Client as TokenClient, StellarAssetClient},
        Env,
    };

    struct TestSetup {
        env: Env,
        payer: Address,
        payee: Address,
        oracle: Address,
        token: Address,
    }

    fn setup() -> TestSetup {
        let env = Env::default();
        env.mock_all_auths();
        let payer = Address::generate(&env);
        let payee = Address::generate(&env);
        let oracle = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(admin).address();
        let sac = StellarAssetClient::new(&env, &token);
        sac.mint(&payer, &10_000_000);
        TestSetup {
            env,
            payer,
            payee,
            oracle,
            token,
        }
    }

    fn client(env: &Env) -> ConditionalPaymentContractClient<'_> {
        let id = env.register_contract(None, ConditionalPaymentContract);
        ConditionalPaymentContractClient::new(env, &id)
    }

    fn balance(env: &Env, token: &Address, addr: &Address) -> i128 {
        TokenClient::new(env, token).balance(addr)
    }

    #[test]
    fn deposit_and_confirm_moves_tokens() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let cond = String::from_str(&s.env, "INV-2026-001");
        let id = c.deposit(
            &s.payer, &s.payee, &s.oracle, &s.token, &5_000i128, &cond, &100u32,
        );

        // Funds left the payer and are held by the contract.
        let contract = c.address.clone();
        assert_eq!(balance(&s.env, &s.token, &s.payer), 10_000_000 - 5_000);
        assert_eq!(balance(&s.env, &s.token, &contract), 5_000);
        assert_eq!(c.status(&id), PaymentStatus::Pending);

        c.confirm(&id);
        assert_eq!(c.status(&id), PaymentStatus::Released);
        assert_eq!(balance(&s.env, &s.token, &contract), 0);
        assert_eq!(balance(&s.env, &s.token, &s.payee), 5_000);
    }

    #[test]
    fn cancel_by_payer_refunds_tokens() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let cond = String::from_str(&s.env, "INV-2026-002");
        let id = c.deposit(
            &s.payer, &s.payee, &s.oracle, &s.token, &1_000i128, &cond, &200u32,
        );

        c.cancel(&id);
        assert_eq!(c.status(&id), PaymentStatus::Cancelled);
        assert_eq!(balance(&s.env, &s.token, &s.payer), 10_000_000);
        assert_eq!(balance(&s.env, &s.token, &c.address), 0);
    }

    #[test]
    fn timeout_refund_returns_tokens_to_payer() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let cond = String::from_str(&s.env, "INV-2026-003");
        let id = c.deposit(
            &s.payer, &s.payee, &s.oracle, &s.token, &2_000i128, &cond, &10u32,
        );

        s.env.ledger().with_mut(|li| li.sequence_number += 20);
        c.timeout_refund(&id);
        assert_eq!(c.status(&id), PaymentStatus::Refunded);
        assert_eq!(balance(&s.env, &s.token, &s.payer), 10_000_000);
        assert_eq!(balance(&s.env, &s.token, &c.address), 0);
    }

    #[test]
    fn double_confirm_is_rejected() {
        let s = setup();
        let c = client(&s.env);
        let cond = String::from_str(&s.env, "INV-2026-004");
        let id = c.deposit(
            &s.payer, &s.payee, &s.oracle, &s.token, &500i128, &cond, &100u32,
        );
        c.confirm(&id);
        assert_eq!(c.status(&id), PaymentStatus::Released);

        // Second confirm fails: the payment is already terminal, and the
        // tokens have left the contract.
        let result = c.try_confirm(&id);
        assert!(result.is_err());
        assert_eq!(balance(&s.env, &s.token, &s.payee), 500);
    }

    #[test]
    fn confirm_after_timeout_panics() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let cond = String::from_str(&s.env, "INV-2026-005");
        let id = c.deposit(
            &s.payer, &s.payee, &s.oracle, &s.token, &500i128, &cond, &10u32,
        );

        s.env.ledger().with_mut(|li| li.sequence_number += 10);
        let result = c.try_confirm(&id);
        assert!(result.is_err());
        // Funds still held: only the timeout path may move them.
        assert_eq!(balance(&s.env, &s.token, &c.address), 500);
        assert_eq!(c.status(&id), PaymentStatus::Pending);
    }

    #[test]
    fn cancel_after_timeout_is_rejected() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let cond = String::from_str(&s.env, "INV-2026-006");
        let id = c.deposit(
            &s.payer, &s.payee, &s.oracle, &s.token, &500i128, &cond, &10u32,
        );

        s.env.ledger().with_mut(|li| li.sequence_number += 10);
        let result = c.try_cancel(&id);
        assert!(result.is_err());
        assert_eq!(c.status(&id), PaymentStatus::Pending);
    }

    #[test]
    fn unauthorised_confirm_reverts() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let cond = String::from_str(&s.env, "INV-2026-007");
        let id = c.deposit(
            &s.payer, &s.payee, &s.oracle, &s.token, &700i128, &cond, &100u32,
        );

        // No auth entries at all → the oracle's require_auth() fails.
        s.env.set_auths(&[]);
        let result = c.try_confirm(&id);
        assert!(result.is_err());
        assert_eq!(c.status(&id), PaymentStatus::Pending);
        assert_eq!(balance(&s.env, &s.token, &c.address), 700);
    }
}
