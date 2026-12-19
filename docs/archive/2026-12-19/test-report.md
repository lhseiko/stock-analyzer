# 测试回归报告（docs/test-report.md）

> 生成时间：2026-12-17T16:08:57.656Z
> 模式：quick（跳过需网络测试）
> 命令：`node scripts/run_all_tests.js --quick`

> 说明：本文件为人工同步快照（2026-12-17T16:08:57.656Z）；`run_all_tests.js` 自 N4 起默认写入 `tmp/test-report.md`（不入库），后续以 `tmp/test-report.md` 为自动报告落点。

## 结论

**❌ 255/259 通过，失败 4 项**

- 执行测试数：259
- 通过：255　失败：4　跳过（需网络）：22

## 明细

| 状态 | 测试 | 退出码 |
|------|------|--------|
| ✅ | `test_375px_responsive.js` | 0 |
| ✅ | `test_ai_settings_keys.js` | 0 |
| ✅ | `test_analysis_api_contract_e2e.js` | 0 |
| ✅ | `test_analysis_cache_e2e.js` | 0 |
| ✅ | `test_analysis_observability_e2e.js` | 0 |
| ✅ | `test_analysis_switch_e2e.js` | 0 |
| ✅ | `test_analysis_warm.js` | 0 |
| ✅ | `test_api_contracts.js` | 0 |
| ✅ | `test_aspects_budget.js` | 0 |
| ✅ | `test_backup_model.js` | 0 |
| ✅ | `test_bg_preload_indicator.js` | 0 |
| ✅ | `test_broker_turnover.js` | 0 |
| ✅ | `test_buyback_event_weight.js` | 0 |
| ✅ | `test_buyback_plan.js` | 0 |
| ✅ | `test_cache_bust_guard.js` | 0 |
| ✅ | `test_cache_freshness.js` | 0 |
| ✅ | `test_cache_version.js` | 0 |
| ✅ | `test_cap_vol_ratio_chart.js` | 0 |
| ✅ | `test_capital_card_summary.js` | 0 |
| ✅ | `test_capital_digest.js` | 0 |
| ✅ | `test_capital_flow_anchor.js` | 0 |
| ✅ | `test_capital_flow_backfill_ui.js` | 0 |
| ✅ | `test_capital_flow_ledger.js` | 0 |
| ✅ | `test_capital_flow_main_direction.js` | 0 |
| ✅ | `test_capital_flow_mainnet_display.js` | 0 |
| ✅ | `test_capital_flow_merge.js` | 0 |
| ✅ | `test_changjiang_patchJ.js` | 0 |
| ✅ | `test_channel_gateway_degradation.js` | 0 |
| ✅ | `test_chart_legend.js` | 0 |
| ✅ | `test_chart_range_cursor.js` | 0 |
| ✅ | `test_color_semantics.js` | 0 |
| ✅ | `test_conclusion_meta.js` | 0 |
| ✅ | `test_consistency_audit.js` | 0 |
| ✅ | `test_current_quote_refresh.js` | 0 |
| ✅ | `test_daily_market_review.js` | 0 |
| ✅ | `test_daily_review.js` | 0 |
| ✅ | `test_dashboard_ui_d.js` | 0 |
| ✅ | `test_data_arrival.js` | 0 |
| ✅ | `test_data_contract.js` | 0 |
| ✅ | `test_data_honesty.js` | 0 |
| ✅ | `test_decision_feed.js` | 0 |
| ✅ | `test_deep_chip_u1.js` | 0 |
| ✅ | `test_deep_degraded_guard.js` | 0 |
| ✅ | `test_deep_jobs_e2e.js` | 0 |
| ✅ | `test_diff_log.js` | 0 |
| ✅ | `test_e2e_chains.js` | 0 |
| ✅ | `test_earnings_cache_freshness.js` | 0 |
| ✅ | `test_earnings_insight_format.js` | 0 |
| ✅ | `test_earnings_period_normalize.js` | 0 |
| ✅ | `test_earnings_symbol_normalize.js` | 0 |
| ✅ | `test_em_mainnet_finalize_guard.js` | 0 |
| ✅ | `test_emotion_bars_cache.js` | 0 |
| ✅ | `test_emotion_factor_audit.js` | 0 |
| ✅ | `test_emotion_judgment_consistency.js` | 0 |
| ✅ | `test_emotion_learning_health.js` | 0 |
| ✅ | `test_emotion_margin_dual.js` | 0 |
| ✅ | `test_emotion_margin_render.js` | 0 |
| ✅ | `test_emotion_rectification.js` | 0 |
| ✅ | `test_emotion_watch.js` | 0 |
| ✅ | `test_etf_cash_trend.js` | 0 |
| ✅ | `test_etf_cumulative_columns.js` | 0 |
| ✅ | `test_etf_flow.js` | 0 |
| ✅ | `test_etf_flow_daily_collect.js` | 0 |
| ✅ | `test_etf_flow_holiday_guard.js` | 0 |
| ❌ | `test_etf_flow_sharedate_collision.js` | 1 |
| ✅ | `test_etf_monthly_provisional.js` | 0 |
| ✅ | `test_etf_net_ratio.js` | 0 |
| ✅ | `test_etf_struct_gap.js` | 0 |
| ✅ | `test_etf_trend_autoscale.js` | 0 |
| ✅ | `test_etf_universe_integrity.js` | 0 |
| ✅ | `test_event_frontrun.js` | 0 |
| ✅ | `test_event_guardrails.js` | 0 |
| ✅ | `test_event_weight_sentiment_acc.js` | 0 |
| ✅ | `test_extract_query_fallback.js` | 0 |
| ✅ | `test_factor_corr.js` | 0 |
| ✅ | `test_factor_corr_preserve.js` | 0 |
| ✅ | `test_factor_corr_windows.js` | 0 |
| ✅ | `test_factor_direction.js` | 0 |
| ✅ | `test_factor_hash.js` | 0 |
| ✅ | `test_fallback_chain_e2e.js` | 0 |
| ✅ | `test_fallback_switch.js` | 0 |
| ✅ | `test_feed_gate.js` | 0 |
| ✅ | `test_feed_http.js` | 0 |
| ✅ | `test_feed_switchback_log.js` | 0 |
| ✅ | `test_finance_history.js` | 0 |
| ✅ | `test_fundamental_conclusion.js` | 0 |
| ✅ | `test_goodwill_metric.js` | 0 |
| ✅ | `test_health_metrics_e2e.js` | 0 |
| ✅ | `test_health_panel.js` | 0 |
| ✅ | `test_holdings_forced_reduction.js` | 0 |
| ✅ | `test_home_rank_scroll.js` | 0 |
| ✅ | `test_hot_topics_baseline.js` | 0 |
| ✅ | `test_hot_topics_consistency.js` | 0 |
| ✅ | `test_hot_topics_merge.js` | 0 |
| ✅ | `test_hot_topics_news_sources.js` | 0 |
| ✅ | `test_hot_topics_score.js` | 0 |
| ✅ | `test_hot_topics_stale_fix.js` | 0 |
| ❌ | `test_hot_topics_topics.js` | 1 |
| ✅ | `test_huaan_sotp.js` | 0 |
| ✅ | `test_incident_regressions.js` | 0 |
| ✅ | `test_index_pe_window_high.js` | 0 |
| ✅ | `test_industry_policy_match.js` | 0 |
| ✅ | `test_industry_tab_rank.js` | 0 |
| ✅ | `test_inflight.js` | 0 |
| ❌ | `test_inv_investigation.js` | 1 |
| ✅ | `test_kline_chain_consistency.js` | 0 |
| ✅ | `test_kline_chain_guard.js` | 0 |
| ✅ | `test_latest_report_period.js` | 0 |
| ✅ | `test_layer2_macro.js` | 0 |
| ✅ | `test_layer2_wire.js` | 0 |
| ✅ | `test_left_card_prior_alignment.js` | 0 |
| ✅ | `test_limit_board_top.js` | 0 |
| ✅ | `test_limit_pool_store.js` | 0 |
| ✅ | `test_local_date.js` | 0 |
| ✅ | `test_logic_model.js` | 0 |
| ✅ | `test_lookahead_guard.js` | 0 |
| ✅ | `test_macro_sentiment_factors.js` | 0 |
| ✅ | `test_mainfund_stable_source.js` | 0 |
| ✅ | `test_mainnet_gap_heal.js` | 0 |
| ✅ | `test_manual_zone_reversal.js` | 0 |
| ✅ | `test_manual_zones.js` | 0 |
| ✅ | `test_margin_caliber_rename.js` | 0 |
| ✅ | `test_margin_short_display.js` | 0 |
| ✅ | `test_market_ai_cache_notes.js` | 0 |
| ✅ | `test_market_context_snapshot.js` | 0 |
| ✅ | `test_market_emotion.js` | 0 |
| ✅ | `test_market_emotion_volume_text.js` | 0 |
| ✅ | `test_market_linkage.js` | 0 |
| ✅ | `test_market_log_db.js` | 0 |
| ✅ | `test_market_snapshot.js` | 0 |
| ✅ | `test_market_tech_settle.js` | 0 |
| ✅ | `test_market_technical.js` | 0 |
| ✅ | `test_market_volume_root_migration.js` | 0 |
| ✅ | `test_marketcap_ttm_current.js` | 0 |
| ✅ | `test_metric_analysis.js` | 0 |
| ✅ | `test_metric_analysis_order.js` | 0 |
| ✅ | `test_metric_analysis_vote.js` | 0 |
| ✅ | `test_metric_ocf_dims.js` | 0 |
| ✅ | `test_mfi_tone_align.js` | 0 |
| ✅ | `test_minute_chart.js` | 0 |
| ✅ | `test_model_policy.js` | 0 |
| ✅ | `test_model_switch_lock.js` | 0 |
| ✅ | `test_module_sync.js` | 0 |
| ✅ | `test_moneyflow_hosts.js` | 0 |
| ✅ | `test_news_sector_impact.js` | 0 |
| ✅ | `test_news_sector_scoring.js` | 0 |
| ✅ | `test_no_external_judgment.js` | 0 |
| ✅ | `test_non_trading_day_policy.js` | 0 |
| ✅ | `test_notes_scope_switch.js` | 0 |
| ✅ | `test_p1_feed_read.js` | 0 |
| ✅ | `test_p2_claims_zero_diff.js` | 0 |
| ✅ | `test_p2_news_read_fix.js` | 0 |
| ✅ | `test_peg_data.js` | 0 |
| ✅ | `test_pos_vm_strong.js` | 0 |
| ✅ | `test_pos_volume_matrix.js` | 0 |
| ✅ | `test_position_longterm.js` | 0 |
| ✅ | `test_position_trend_segment.js` | 0 |
| ✅ | `test_position_unified.js` | 0 |
| ✅ | `test_posj_symmetry.js` | 0 |
| ✅ | `test_r31_sector_peer_source.js` | 0 |
| ❌ | `test_r32_data_source.js` | 1 |
| ✅ | `test_r39_daily_bars_incremental.js` | 0 |
| ✅ | `test_r42_no_degrade.js` | 0 |
| ✅ | `test_r43_clevel.js` | 0 |
| ✅ | `test_r47_g2_rules.js` | 0 |
| ✅ | `test_r47_page_g2.js` | 0 |
| ✅ | `test_r47_snapshot.js` | 0 |
| ✅ | `test_r47_wiring.js` | 0 |
| ✅ | `test_r48_macro_collision.js` | 0 |
| ✅ | `test_r49_fetch_hardening.js` | 0 |
| ✅ | `test_r50_page_g2_moved.js` | 0 |
| ✅ | `test_r52_longterm_ready.js` | 0 |
| ✅ | `test_r53_score_mapping.js` | 0 |
| ✅ | `test_r55_val_position.js` | 0 |
| ✅ | `test_r57_structure_term.js` | 0 |
| ✅ | `test_r58_sent_dir_band.js` | 0 |
| ✅ | `test_r74_val_snapshot.js` | 0 |
| ✅ | `test_r75_val_label.js` | 0 |
| ✅ | `test_r79_bump_args.js` | 0 |
| ✅ | `test_r81_etf_rebuild_after_collect.js` | 0 |
| ✅ | `test_r84_asof_caliber.js` | 0 |
| ✅ | `test_r85_index_rebuild.js` | 0 |
| ✅ | `test_r86_sw_warm.js` | 0 |
| ✅ | `test_r88_failed_semantics.js` | 0 |
| ✅ | `test_r89_runerror_split.js` | 0 |
| ✅ | `test_r90_insurance_standards.js` | 0 |
| ✅ | `test_r91_securities_standards.js` | 0 |
| ✅ | `test_r92_ivd_standards.js` | 0 |
| ✅ | `test_range_detector.js` | 0 |
| ✅ | `test_render_conclusion_parts.js` | 0 |
| ✅ | `test_report_dedup.js` | 0 |
| ✅ | `test_review_engines.js` | 0 |
| ✅ | `test_review_gen_e2e.js` | 0 |
| ✅ | `test_rollback_48h.js` | 0 |
| ✅ | `test_run_record_e2e.js` | 0 |
| ✅ | `test_sanxi_selling_expense.js` | 0 |
| ✅ | `test_schema_diff.js` | 0 |
| ✅ | `test_schema_version_guard.js` | 0 |
| ✅ | `test_search_cache.js` | 0 |
| ✅ | `test_search_quota_guard.js` | 0 |
| ✅ | `test_sector_crowding.js` | 0 |
| ✅ | `test_sector_leader_kind.js` | 0 |
| ✅ | `test_sentiment_hit_direction.js` | 0 |
| ✅ | `test_shadow_guard.js` | 0 |
| ✅ | `test_shareholder_period.js` | 0 |
| ✅ | `test_shareholder_price_trend.js` | 0 |
| ✅ | `test_single_source_enforce.js` | 0 |
| ✅ | `test_single_source_taxonomy.js` | 0 |
| ✅ | `test_source_health.js` | 0 |
| ✅ | `test_start_vbs.js` | 0 |
| ✅ | `test_stock_banner_status_slot.js` | 0 |
| ✅ | `test_stock_decision_rules.js` | 0 |
| ✅ | `test_stock_log.js` | 0 |
| ✅ | `test_stock_review.js` | 0 |
| ✅ | `test_stock_review_bar_finalized.js` | 0 |
| ✅ | `test_stock_review_data_gaps.js` | 0 |
| ✅ | `test_store.js` | 0 |
| ✅ | `test_swallow_catch_guard.js` | 0 |
| ✅ | `test_tech_accuracy.js` | 0 |
| ✅ | `test_tech_face_overdue.js` | 0 |
| ✅ | `test_ths_backfill.js` | 0 |
| ✅ | `test_ths_daily_cache.js` | 0 |
| ✅ | `test_ths_kline.js` | 0 |
| ✅ | `test_timer_lifecycle.js` | 0 |
| ✅ | `test_topic_engines.js` | 0 |
| ✅ | `test_trading_calendar.js` | 0 |
| ✅ | `test_tz_smoke.js` | 0 |
| ✅ | `test_valuation_cache_anchor.js` | 0 |
| ✅ | `test_valuation_changjiang.js` | 0 |
| ✅ | `test_valuation_haitian.js` | 0 |
| ✅ | `test_valuation_huaan.js` | 0 |
| ✅ | `test_valuation_pingan.js` | 0 |
| ✅ | `test_valuation_sanxi.js` | 0 |
| ✅ | `test_valuation_silan.js` | 0 |
| ✅ | `test_valuation_wanrun.js` | 0 |
| ✅ | `test_valuation_weigao.js` | 0 |
| ✅ | `test_valuation_xinyangfeng.js` | 0 |
| ✅ | `test_value_trap.js` | 0 |
| ✅ | `test_volume_20day_avg_ratio.js` | 0 |
| ✅ | `test_volume_caliber_20261024c.js` | 0 |
| ✅ | `test_volume_caliber_warn.js` | 0 |
| ✅ | `test_volume_confirm_label.js` | 0 |
| ✅ | `test_volume_consistency.js` | 0 |
| ✅ | `test_volume_engine.js` | 0 |
| ✅ | `test_volume_gap_label.js` | 0 |
| ✅ | `test_volume_latest_day.js` | 0 |
| ✅ | `test_volume_low_huge_not_down.js` | 0 |
| ✅ | `test_volume_merge.js` | 0 |
| ✅ | `test_volume_price_signal_wiring.js` | 0 |
| ✅ | `test_volume_ratio_labels.js` | 0 |
| ✅ | `test_volume_root_migration.js` | 0 |
| ✅ | `test_volume_single_source.js` | 0 |
| ✅ | `test_volume_unit_contract.js` | 0 |
| ✅ | `test_vp_conclusion_unified.js` | 0 |
| ✅ | `test_vp_ratio_interpret.js` | 0 |
| ✅ | `test_zone_level_hints.js` | 0 |
| ✅ | `test_zone_resonance.js` | 0 |
| ✅ | `test_zone_reversal.js` | 0 |
| ✅ | `test_zone_validity.js` | 0 |

> 以下需网络测试在本模式被跳过（用 `node scripts/run_all_tests.js` 全量执行）：
> - `test_ai_provider_switch.js`
> - `test_api_smoke.js`
> - `test_deep_summary.js`
> - `test_etf_card_layout.js`
> - `test_growth_caliber.js`
> - `test_hot_news_multisource.js`
> - `test_hot_topics_xueqiu.js`
> - `test_index_sina_fallback.js`
> - `test_layer2_news.js`
> - `test_llm_stream_fallback.js`
> - `test_metric_analysis_nbv.js`
> - `test_news_time.js`
> - `test_note_attachments_tags.js`
> - `test_platform_purity.js`
> - `test_r52_industry_analysis.js`
> - `test_r52_page_g2_sync.js`
> - `test_r93_tech_card_summary.js`
> - `test_sector_market_cap_fallback.js`
> - `test_switch_stock.js`
> - `test_tkline_host.js`
> - `test_us_treasury.js`
> - `test_zone_sort_order.js`
