#![no_std]
//! DisburseEscrow — multi-party escrow for humanitarian aid and payroll disbursements.
//! Supports unanimous release, arbiter resolution, and dispute flow.
//!
//! Funds are held in the contract itself: `deposit` pulls SAC tokens from the
//! depositor, and every terminal state transfers them out — release to the
//! beneficiary, otherwise back to the depositor.
// Soroban entry points legitimately carry all parties plus the token address.
#![allow(clippy::too_many_arguments)]
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token::Client as TokenClient, Address, Env,
    Vec,
};

#[contracttype]
#[derive(Clone, PartialEq, Debug)]
pub enum EscrowState {
    Pending,
    Released,
    Refunded,
    Disputed,
    Resolved,
}

#[contracttype]
#[derive(Clone)]
pub struct DisburseEscrow {
    pub depositor: Address,
    pub beneficiary: Address,
    pub arbiter: Address,
    pub token: Address, // SAC token contract address
    pub amount: i128,
    pub timeout_ledger: u32,
    pub state: EscrowState,
    pub approvals: Vec<Address>, // addresses that have approved release
    pub required_approvals: u32,
}

#[contracttype]
pub enum Key {
    Escrow(u64),
    Counter,
}

#[contract]
pub struct DisburseEscrowContract;

#[contractimpl]
impl DisburseEscrowContract {
    /// Deposit funds into escrow. Depositor must authorise.
    /// Transfers `amount` of `token` from the depositor into the contract.
    pub fn deposit(
        env: Env,
        depositor: Address,
        beneficiary: Address,
        arbiter: Address,
        token: Address,
        amount: i128,
        timeout_ledgers: u32,
        required_approvals: u32,
    ) -> u64 {
        depositor.require_auth();
        assert!(amount > 0, "amount must be positive");
        assert!(required_approvals >= 1, "need at least one approval");
        // Only the depositor and arbiter are eligible approvers.
        assert!(
            required_approvals <= 2,
            "required_approvals exceeds eligible approvers"
        );

        let id: u64 = env.storage().instance().get(&Key::Counter).unwrap_or(0u64) + 1;
        env.storage().instance().set(&Key::Counter, &id);

        let escrow = DisburseEscrow {
            depositor: depositor.clone(),
            beneficiary,
            arbiter,
            token: token.clone(),
            amount,
            timeout_ledger: env.ledger().sequence() + timeout_ledgers,
            state: EscrowState::Pending,
            approvals: Vec::new(&env),
            required_approvals,
        };

        // Pull funds from the depositor into the contract before recording state.
        let contract = env.current_contract_address();
        TokenClient::new(&env, &token).transfer(&depositor, &contract, &amount);

        env.storage().persistent().set(&Key::Escrow(id), &escrow);
        env.events().publish((symbol_short!("deposit"), id), amount);
        id
    }

    /// Approve release. Depositor or arbiter can approve.
    /// When required_approvals threshold is met, funds are released automatically.
    pub fn approve(env: Env, id: u64, approver: Address) {
        approver.require_auth();
        let mut escrow: DisburseEscrow = env
            .storage()
            .persistent()
            .get(&Key::Escrow(id))
            .expect("not found");

        assert!(escrow.state == EscrowState::Pending, "not pending");
        let is_authorised = approver == escrow.depositor || approver == escrow.arbiter;
        assert!(is_authorised, "not authorised to approve");

        // Idempotent — skip if already approved by this address
        let already = escrow.approvals.iter().any(|a| a == approver);
        if !already {
            escrow.approvals.push_back(approver.clone());
        }

        env.events()
            .publish((symbol_short!("approve"), id), approver);

        if escrow.approvals.len() >= escrow.required_approvals {
            let beneficiary = escrow.beneficiary.clone();
            Self::settle(&env, &mut escrow, EscrowState::Released, beneficiary);
            env.events()
                .publish((symbol_short!("release"), id), escrow.amount);
        }

        env.storage().persistent().set(&Key::Escrow(id), &escrow);
    }

    /// Refund to depositor after timeout.
    pub fn timeout_refund(env: Env, id: u64) {
        let mut escrow: DisburseEscrow = env
            .storage()
            .persistent()
            .get(&Key::Escrow(id))
            .expect("not found");

        assert!(escrow.state == EscrowState::Pending, "not pending");
        assert!(
            env.ledger().sequence() >= escrow.timeout_ledger,
            "timeout not reached"
        );

        let depositor = escrow.depositor.clone();
        Self::settle(&env, &mut escrow, EscrowState::Refunded, depositor);
        env.storage().persistent().set(&Key::Escrow(id), &escrow);
        env.events()
            .publish((symbol_short!("refund"), id), escrow.amount);
    }

    /// Raise a dispute. Either party can dispute before timeout.
    pub fn dispute(env: Env, id: u64, disputer: Address) {
        disputer.require_auth();
        let mut escrow: DisburseEscrow = env
            .storage()
            .persistent()
            .get(&Key::Escrow(id))
            .expect("not found");

        assert!(escrow.state == EscrowState::Pending, "not pending");
        let is_party = disputer == escrow.depositor || disputer == escrow.beneficiary;
        assert!(is_party, "only parties can dispute");

        escrow.state = EscrowState::Disputed;
        env.storage().persistent().set(&Key::Escrow(id), &escrow);
        env.events()
            .publish((symbol_short!("dispute"), id), disputer);
    }

    /// Arbiter resolves dispute — can release to beneficiary or refund.
    pub fn resolve(env: Env, id: u64, release: bool) {
        let mut escrow: DisburseEscrow = env
            .storage()
            .persistent()
            .get(&Key::Escrow(id))
            .expect("not found");

        escrow.arbiter.require_auth();
        assert!(escrow.state == EscrowState::Disputed, "not disputed");

        let recipient = if release {
            escrow.beneficiary.clone()
        } else {
            escrow.depositor.clone()
        };
        Self::settle(
            &env,
            &mut escrow,
            if release {
                EscrowState::Released
            } else {
                EscrowState::Refunded
            },
            recipient,
        );
        env.storage().persistent().set(&Key::Escrow(id), &escrow);
        env.events()
            .publish((symbol_short!("resolve"), id), release);
    }

    pub fn get(env: Env, id: u64) -> DisburseEscrow {
        env.storage()
            .persistent()
            .get(&Key::Escrow(id))
            .expect("not found")
    }

    /// Mark an escrow terminal and move its tokens to `recipient`.
    fn settle(env: &Env, escrow: &mut DisburseEscrow, state: EscrowState, recipient: Address) {
        let contract = env.current_contract_address();
        TokenClient::new(env, &escrow.token).transfer(&contract, &recipient, &escrow.amount);
        escrow.state = state;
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
        depositor: Address,
        beneficiary: Address,
        arbiter: Address,
        token: Address,
    }

    fn setup() -> TestSetup {
        let env = Env::default();
        env.mock_all_auths();
        let depositor = Address::generate(&env);
        let beneficiary = Address::generate(&env);
        let arbiter = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(admin).address();
        let sac = StellarAssetClient::new(&env, &token);
        sac.mint(&depositor, &10_000_000);
        TestSetup {
            env,
            depositor,
            beneficiary,
            arbiter,
            token,
        }
    }

    fn client(env: &Env) -> DisburseEscrowContractClient<'_> {
        let id = env.register_contract(None, DisburseEscrowContract);
        DisburseEscrowContractClient::new(env, &id)
    }

    fn balance(env: &Env, token: &Address, addr: &Address) -> i128 {
        TokenClient::new(env, token).balance(addr)
    }

    #[test]
    fn single_approval_releases_tokens() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let id = c.deposit(
            &s.depositor,
            &s.beneficiary,
            &s.arbiter,
            &s.token,
            &10_000i128,
            &100u32,
            &1u32,
        );

        let contract = c.address.clone();
        assert_eq!(balance(&s.env, &s.token, &contract), 10_000);

        c.approve(&id, &s.depositor);
        assert_eq!(c.get(&id).state, EscrowState::Released);
        assert_eq!(balance(&s.env, &s.token, &contract), 0);
        assert_eq!(balance(&s.env, &s.token, &s.beneficiary), 10_000);
    }

    #[test]
    fn unanimous_approval_requires_both() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let id = c.deposit(
            &s.depositor,
            &s.beneficiary,
            &s.arbiter,
            &s.token,
            &4_000i128,
            &100u32,
            &2u32,
        );

        // First approval alone does not release.
        c.approve(&id, &s.depositor);
        assert_eq!(c.get(&id).state, EscrowState::Pending);
        assert_eq!(balance(&s.env, &s.token, &s.beneficiary), 0);

        c.approve(&id, &s.arbiter);
        assert_eq!(c.get(&id).state, EscrowState::Released);
        assert_eq!(balance(&s.env, &s.token, &s.beneficiary), 4_000);
    }

    #[test]
    fn dispute_and_resolve_refund() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let id = c.deposit(
            &s.depositor,
            &s.beneficiary,
            &s.arbiter,
            &s.token,
            &500i128,
            &200u32,
            &1u32,
        );

        c.dispute(&id, &s.depositor);
        assert_eq!(c.get(&id).state, EscrowState::Disputed);

        c.resolve(&id, &false);
        assert_eq!(c.get(&id).state, EscrowState::Refunded);
        assert_eq!(balance(&s.env, &s.token, &s.depositor), 10_000_000);
        assert_eq!(balance(&s.env, &s.token, &c.address), 0);
    }

    #[test]
    fn dispute_and_resolve_release() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let id = c.deposit(
            &s.depositor,
            &s.beneficiary,
            &s.arbiter,
            &s.token,
            &800i128,
            &200u32,
            &1u32,
        );

        c.dispute(&id, &s.beneficiary);
        c.resolve(&id, &true);
        assert_eq!(c.get(&id).state, EscrowState::Released);
        assert_eq!(balance(&s.env, &s.token, &s.beneficiary), 800);
    }

    #[test]
    fn timeout_refund_returns_tokens() {
        let s = setup();
        let c = client(&s.env);
        s.env.mock_all_auths();
        let id = c.deposit(
            &s.depositor,
            &s.beneficiary,
            &s.arbiter,
            &s.token,
            &3_000i128,
            &10u32,
            &1u32,
        );

        s.env.ledger().with_mut(|li| li.sequence_number += 10);
        c.timeout_refund(&id);
        assert_eq!(c.get(&id).state, EscrowState::Refunded);
        assert_eq!(balance(&s.env, &s.token, &s.depositor), 10_000_000);
        assert_eq!(balance(&s.env, &s.token, &c.address), 0);
    }
}
