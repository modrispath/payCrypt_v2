//! Property-based tests for fee / payment-amount / balance-delta
//! arithmetic (issue #1091).
//!
//! The issue names `FeeCalculation`, `PaymentAmount`, and `BalanceDelta`
//! strategies. Those exact type names do not exist in this codebase; the
//! arithmetic they describe lives in `contracts/src/fees.rs`
//! (`FeeConfig` + `compute_fees` -> `FeeBreakdown`, where the principal is
//! the payment amount and `total_debit() - principal` is the balance
//! delta charged on top). The strategies below are named after the issue
//! and generate those real inputs.
//!
//! `contracts/src/fees.rs` is not currently wired into a crate, so it is
//! included by path here. That also runs its unit tests under
//! `cargo test` in CI instead of leaving them uncompiled.
//!
//! Note on bounds: the principal is a `u64`; fee multiplication is done
//! in `u128` internally. The properties therefore cover the full `u64`
//! principal range (including `u64::MAX`) and assert the `u128`
//! intermediate never panics or wraps -- there is no `u128` principal
//! API to generate for.

#[path = "../contracts/src/fees.rs"]
mod fees;

use fees::{
    compute_fees, FeeConfig, FeeError, FeePayer, BPS_DENOMINATOR, MAX_NETWORK_FEE_BPS,
    MAX_PROTOCOL_FEE_BPS,
};
use proptest::prelude::*;

/// A payment amount: any `u64` principal, biased toward the edges
/// (zero, dust, and near-max) where rounding/overflow bugs hide.
fn payment_amount() -> impl Strategy<Value = u64> {
    prop_oneof![
        1 => Just(0u64),
        1 => 0u64..=10_000,
        3 => any::<u64>(),
        1 => (u64::MAX - 10_000)..=u64::MAX,
    ]
}

/// A fee calculation input: a valid (in-bounds) fee configuration.
fn fee_calculation() -> impl Strategy<Value = FeeConfig> {
    (
        0u16..=MAX_PROTOCOL_FEE_BPS,
        0u16..=MAX_NETWORK_FEE_BPS,
        prop_oneof![
            Just(FeePayer::Sender),
            Just(FeePayer::Sponsor),
            Just(FeePayer::Relayer),
        ],
    )
        .prop_map(|(protocol, network, payer)| {
            FeeConfig::new(protocol, network, payer).expect("generated bps are in bounds")
        })
}

/// A balance delta scenario: a starting balance and a payment amount.
/// The payer's balance must cover `total_debit`, and what remains is
/// `balance - total_debit`; the recipient's delta is the principal.
fn balance_delta() -> impl Strategy<Value = (u64, u64)> {
    (payment_amount(), payment_amount())
}

fn exact_fee(principal: u64, bps: u16) -> u128 {
    (principal as u128) * (bps as u128) / (BPS_DENOMINATOR as u128)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// Fees are the exact floor of principal * bps / 10_000 (computed in
    /// u128), the principal is never reduced, and the only failure mode
    /// is a total debit that does not fit in u64.
    #[test]
    fn fee_calculation_is_exact_and_never_panics(
        principal in payment_amount(),
        config in fee_calculation(),
    ) {
        let protocol = exact_fee(principal, config.protocol_fee_bps());
        let network = exact_fee(principal, config.network_fee_bps());
        let total = principal as u128 + protocol + network;
        match compute_fees(principal, &config, None) {
            Ok(breakdown) => {
                prop_assert!(total <= u64::MAX as u128);
                prop_assert_eq!(breakdown.principal, principal);
                prop_assert_eq!(breakdown.protocol_fee as u128, protocol);
                prop_assert_eq!(breakdown.network_fee as u128, network);
                prop_assert_eq!(breakdown.total_fees().unwrap() as u128, protocol + network);
                prop_assert_eq!(breakdown.total_debit().unwrap() as u128, total);
            }
            Err(err) => {
                prop_assert_eq!(err, FeeError::Overflow);
                prop_assert!(total > u64::MAX as u128);
            }
        }
    }

    /// Zero amount: no fees, no debit, for every valid configuration.
    #[test]
    fn zero_amount_has_zero_fees(config in fee_calculation()) {
        let breakdown = compute_fees(0, &config, None).unwrap();
        prop_assert_eq!(breakdown.principal, 0);
        prop_assert_eq!(breakdown.protocol_fee, 0);
        prop_assert_eq!(breakdown.network_fee, 0);
        prop_assert_eq!(breakdown.total_debit().unwrap(), 0);
    }

    /// Monotonicity in amount: a larger principal never pays a smaller
    /// fee at the same rates (when both totals are representable).
    #[test]
    fn fees_are_monotonic_in_amount(
        a in payment_amount(),
        b in payment_amount(),
        config in fee_calculation(),
    ) {
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        if let (Ok(lo_bd), Ok(hi_bd)) = (
            compute_fees(lo, &config, None),
            compute_fees(hi, &config, None),
        ) {
            prop_assert!(lo_bd.protocol_fee <= hi_bd.protocol_fee);
            prop_assert!(lo_bd.network_fee <= hi_bd.network_fee);
            prop_assert!(lo_bd.total_debit().unwrap() <= hi_bd.total_debit().unwrap());
        }
    }

    /// Monotonicity in rate: raising either bps never lowers that fee.
    #[test]
    fn fees_are_monotonic_in_bps(
        principal in payment_amount(),
        lo_bps in 0u16..=MAX_PROTOCOL_FEE_BPS,
        hi_bps in 0u16..=MAX_PROTOCOL_FEE_BPS,
    ) {
        let (lo, hi) = if lo_bps <= hi_bps { (lo_bps, hi_bps) } else { (hi_bps, lo_bps) };
        let lo_cfg = FeeConfig::new(lo, 0, FeePayer::Sender).unwrap();
        let hi_cfg = FeeConfig::new(hi, 0, FeePayer::Sender).unwrap();
        if let (Ok(lo_bd), Ok(hi_bd)) = (
            compute_fees(principal, &lo_cfg, None),
            compute_fees(principal, &hi_cfg, None),
        ) {
            prop_assert!(lo_bd.protocol_fee <= hi_bd.protocol_fee);
        }
    }

    /// Commutativity of fee splits: swapping the protocol/network rates
    /// swaps the two fee components and leaves total fees and total
    /// debit unchanged. (Rates are generated within the smaller network
    /// bound so both configurations are valid.)
    #[test]
    fn fee_split_commutes(
        principal in payment_amount(),
        a_bps in 0u16..=MAX_NETWORK_FEE_BPS,
        b_bps in 0u16..=MAX_NETWORK_FEE_BPS,
    ) {
        let ab = FeeConfig::new(a_bps, b_bps, FeePayer::Sender).unwrap();
        let ba = FeeConfig::new(b_bps, a_bps, FeePayer::Sender).unwrap();
        match (compute_fees(principal, &ab, None), compute_fees(principal, &ba, None)) {
            (Ok(ab_bd), Ok(ba_bd)) => {
                prop_assert_eq!(ab_bd.protocol_fee, ba_bd.network_fee);
                prop_assert_eq!(ab_bd.network_fee, ba_bd.protocol_fee);
                prop_assert_eq!(ab_bd.total_fees().unwrap(), ba_bd.total_fees().unwrap());
                prop_assert_eq!(ab_bd.total_debit().unwrap(), ba_bd.total_debit().unwrap());
            }
            (Err(ab_err), Err(ba_err)) => prop_assert_eq!(ab_err, ba_err),
            _ => prop_assert!(false, "split order changed success/failure"),
        }
    }

    /// Splitting a payment in two never charges more total fee than the
    /// combined payment, and undercharges by at most one unit per fee
    /// component (the floor-rounding remainder).
    #[test]
    fn splitting_a_payment_bounds_total_fees(
        a in 0u64..=1_000_000_000,
        b in 0u64..=1_000_000_000,
        config in fee_calculation(),
    ) {
        let combined = compute_fees(a + b, &config, None).unwrap();
        let split_a = compute_fees(a, &config, None).unwrap();
        let split_b = compute_fees(b, &config, None).unwrap();
        let split_fees = split_a.total_fees().unwrap() + split_b.total_fees().unwrap();
        let combined_fees = combined.total_fees().unwrap();
        prop_assert!(split_fees <= combined_fees);
        prop_assert!(combined_fees - split_fees <= 2);
    }

    /// Balance delta: if the payer balance covers the total debit, the
    /// remaining balance plus the recipient's principal plus the fees
    /// exactly reconstructs the starting balance (no value created or
    /// destroyed); if it does not cover it, that is detectable by
    /// comparing balance to total_debit.
    #[test]
    fn balance_delta_conserves_value(
        (balance, principal) in balance_delta(),
        config in fee_calculation(),
    ) {
        if let Ok(breakdown) = compute_fees(principal, &config, None) {
            let total_debit = breakdown.total_debit().unwrap();
            if balance >= total_debit {
                let remaining = balance - total_debit;
                prop_assert_eq!(
                    remaining as u128
                        + breakdown.principal as u128
                        + breakdown.total_fees().unwrap() as u128,
                    balance as u128
                );
            } else {
                prop_assert!(balance < total_debit);
            }
        }
    }

    /// Out-of-bounds rates are always rejected, whatever the amount.
    #[test]
    fn out_of_bounds_bps_are_rejected(
        principal in payment_amount(),
        protocol in (MAX_PROTOCOL_FEE_BPS + 1)..=u16::MAX,
        network in (MAX_NETWORK_FEE_BPS + 1)..=u16::MAX,
    ) {
        prop_assert_eq!(
            FeeConfig::new(protocol, 0, FeePayer::Sender),
            Err(FeeError::ProtocolFeeOutOfBounds)
        );
        prop_assert_eq!(
            FeeConfig::new(0, network, FeePayer::Sender),
            Err(FeeError::NetworkFeeOutOfBounds)
        );
        // A config smuggled past the constructor is still rejected by
        // compute_fees validation.
        let smuggled = FeeConfig {
            protocol_fee_bps: protocol,
            network_fee_bps: 0,
            default_payer: FeePayer::Sender,
        };
        prop_assert_eq!(
            compute_fees(principal, &smuggled, None),
            Err(FeeError::ProtocolFeeOutOfBounds)
        );
    }
}

#[test]
fn u64_max_principal_at_max_rates_overflows_total_not_fees() {
    // Regression for the boundary the example tests pointed at: each fee
    // fits in u64 (u128 intermediate), but principal + fees does not, so
    // compute_fees must reject instead of returning an unpayable total.
    let config = FeeConfig::new(
        MAX_PROTOCOL_FEE_BPS,
        MAX_NETWORK_FEE_BPS,
        FeePayer::Sender,
    )
    .unwrap();
    assert_eq!(
        compute_fees(u64::MAX, &config, None),
        Err(FeeError::Overflow)
    );
    // At zero rates the same principal is exact and representable.
    let free = FeeConfig::new(0, 0, FeePayer::Sender).unwrap();
    assert_eq!(
        compute_fees(u64::MAX, &free, None).unwrap().total_debit(),
        Ok(u64::MAX)
    );
}
