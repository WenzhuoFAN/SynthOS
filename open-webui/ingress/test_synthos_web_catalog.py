"""Unit tests for the model catalog curation logic in synthos-web-catalog.patch."""

import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

PATCH_PATH = Path(__file__).with_name('synthos-web-catalog.patch')


def load_catalog_namespace(synthos_web_models=None):
    lines = PATCH_PATH.read_text(encoding='utf-8').splitlines()
    in_functions_hunk = False
    added_lines = []
    for line in lines:
        if line.startswith('@@ -303,'):
            in_functions_hunk = True
            continue
        if in_functions_hunk:
            if line.startswith('@@ '):
                break
            if line.startswith('+'):
                added_lines.append(line[1:])

    source = '\n'.join(added_lines)
    namespace = {'os': os, 're': re}
    env = {} if synthos_web_models is None else {'SYNTHOS_WEB_MODELS': synthos_web_models}
    with patch.dict(os.environ, env, clear=False):
        if synthos_web_models is None:
            os.environ.pop('SYNTHOS_WEB_MODELS', None)
        exec(compile(source, str(PATCH_PATH), 'exec'), namespace)
    return namespace


def make_model(model_id, *, owned_by='openai', efforts=('low', 'medium', 'high')):
    model = {'id': model_id, 'owned_by': owned_by}
    if efforts is not None:
        model['synthos_reasoning_efforts'] = list(efforts) if isinstance(efforts, tuple) else efforts
    return model


class WebCatalogTests(unittest.TestCase):
    PINNED = 'gpt-6.2-sol,gpt-6.2-astra,gpt-6.1-terra,gpt-6-luna'

    def test_deployed_pins_and_pre_retirement_process_use_only_available_models(self):
        compose = (PATCH_PATH.parent.parent / 'docker-compose.yml').read_text(encoding='utf-8')
        self.assertIn(f'SYNTHOS_WEB_MODELS: "{self.PINNED}"', compose)
        ns = load_catalog_namespace(self.PINNED + ',gpt-5.6')
        claude = {'id': 'claude-x', 'synthos_claude_benefit': {'tier': 'annual'}}
        retired = dict(make_model('synthos-old'), preset=True, synthos_base={'id': 'gpt-5.6'})
        models = ns['curate_synthos_web_models']([make_model('gpt-6.2-sol'), retired, claude])
        self.assertEqual([m['id'] for m in models], ['gpt-6.2-sol', 'claude-x'])

    def test_stale_monthly_entitlement_is_not_visible(self):
        ns = load_catalog_namespace(self.PINNED)
        rows = [make_model('gpt-6.2-sol'),
                {'id': 'claude-old', 'synthos_claude_benefit': {'tier': 'monthly'}},
                {'id': 'claude-current', 'synthos_claude_benefit': {'tier': 'annual'}}]
        self.assertEqual([m['id'] for m in ns['curate_synthos_web_models'](rows)],
                         ['gpt-6.2-sol', 'claude-current'])

    def test_newest_first_order_and_auto_inclusion_and_exclusions(self):
        ns = load_catalog_namespace(self.PINNED)
        curate = ns['curate_synthos_web_models']

        models = [
            # Pinned models in scrambled order
            make_model('gpt-6-luna'),
            make_model('gpt-6.1-terra'),
            make_model('gpt-6.2-astra'),
            make_model('gpt-6.2-sol'),
            # Eligible auto models (unsorted)
            make_model('gpt-6.3-sol'),
            make_model('gpt-6.3-astra', efforts=('low', 'medium', 'high', 'xhigh', 'max')),
            make_model('gpt-6.4-nova'),
            make_model('gpt-7-alpha'),
            # Excluded by ID / suffix / version / date
            make_model('gpt-6.2-astra-healthcare'),
            make_model('gpt-image-2'),
            make_model('gpt-5.4'),
            make_model('gpt-5.6'),
            make_model('gpt-6.3-astra-2026-12-01'),
            # Excluded by reasoning / ownership
            make_model('gpt-6.3-noreason', efforts=None),
            make_model('gpt-6.3-emptyreason', efforts=[]),
            make_model('gpt-6.3-badreason', efforts=['low', 'invalid']),
            make_model('gpt-6.3-other', owned_by='anthropic'),
        ]

        curated_ids = [m['id'] for m in curate(models)]
        self.assertEqual(
            curated_ids,
            [
                # Whole menu newest first by (major, minor) desc, then id asc
                'gpt-7-alpha',
                'gpt-6.4-nova',
                'gpt-6.3-astra',
                'gpt-6.3-sol',
                'gpt-6.2-astra',
                'gpt-6.2-sol',
                'gpt-6.1-terra',
                'gpt-6-luna',
            ],
        )

    def test_excluded_suffixes_are_not_auto_included(self):
        ns = load_catalog_namespace('gpt-6.2-sol')
        curate = ns['curate_synthos_web_models']

        excluded_suffixes = (
            'audio',
            'image',
            'realtime',
            'transcribe',
            'tts',
            'preview',
            'codex',
            'mini',
            'nano',
            'pro',
            'healthcare',
            'law',
            'cyber',
            'rosalind',
            'chat',
            'latest',
        )
        models = [make_model('gpt-6.2-sol')] + [
            make_model(f'gpt-6.3-{suffix}') for suffix in excluded_suffixes
        ]
        self.assertEqual([m['id'] for m in curate(models)], ['gpt-6.2-sol'])

    def test_no_upper_cap_on_pinned_models_and_validation_preserved(self):
        eight_models = ','.join(f'gpt-6.{i}-sol' for i in range(8))
        ns = load_catalog_namespace(eight_models)
        self.assertEqual(len(ns['SYNTHOS_WEB_MODELS']), 8)

        with self.assertRaises(RuntimeError):
            load_catalog_namespace('')
        with self.assertRaises(RuntimeError):
            load_catalog_namespace('gpt-6.2-sol,gpt-6.2-sol')
        with self.assertRaises(RuntimeError):
            load_catalog_namespace('gpt-6.2-sol-2026-12-01')

    def test_defaults_unchanged(self):
        ns = load_catalog_namespace(self.PINNED)
        self.assertEqual(
            ns['resolve_synthos_web_defaults'](['other'], 'fallback'),
            ('gpt-6.2-sol', 'gpt-6.2-sol'),
        )

    def test_work_presets_follow_gpt_menu_only_with_listed_base(self):
        ns = load_catalog_namespace(self.PINNED)
        curate = ns['curate_synthos_web_models']

        def preset(model_id, base, **extra):
            model = make_model(model_id, **extra)
            model['preset'] = True
            if base:
                model['synthos_base'] = {'id': base, 'owned_by': 'openai', 'urlIdx': 0}
            return model

        claude = {'id': 'claude-x', 'synthos_claude_benefit': {'tier': 'annual'}}
        models = [
            preset('synthos-work-writing', 'gpt-6.2-sol'),
            make_model('gpt-6.2-sol'),
            claude,
            preset('synthos-work-meeting', 'gpt-6.2-sol'),
            # Base missing from this user's catalogue (no efforts copied, no base).
            preset('synthos-work-astra', None, efforts=None),
            # Base present upstream but curated out of the web menu.
            preset('synthos-work-codex', 'gpt-6.3-codex'),
            make_model('gpt-6.3-codex'),
            # Eligible-looking preset whose recorded base is not listed.
            preset('synthos-work-ghost', 'gpt-6.9-sol'),
        ]
        self.assertEqual(
            [m['id'] for m in curate(models)],
            ['gpt-6.2-sol', 'synthos-work-writing', 'synthos-work-meeting', 'claude-x'],
        )


if __name__ == '__main__':
    unittest.main()
