"""Offline www migration tests with no Docker daemon or network."""
import argparse
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import www_redirect as www


class WwwRedirectTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.work = Path(self.directory.name)
        (self.work / "vhost").mkdir()
        self.hook = self.work / "vhost" / (www.HOST + "_location_override")
        self.args = argparse.Namespace(host="w2w.space", revision="a" * 40, proxy="nginx-proxy",
                                       https_port=443, ca_file=None, probe_address=None)
        self.tool = Mock(work=self.work, args=self.args, network="fixture", proxy={"id": "proxy"})
        self.container = "a" * 64

    def test_http01_location_is_not_duplicated_or_shadowed(self):
        snippet = self.hook.parent / "default"
        self.assertEqual(www.challenge_mode(snippet), "true")
        snippet.write_text("# only comments")
        self.assertEqual(www.challenge_mode(snippet), "true")
        snippet.write_text("location ^~ /.well-known/acme-challenge/ { root /usr/share/nginx/html; try_files $uri =404; }")
        self.assertEqual(www.challenge_mode(snippet), "legacy")
        snippet.write_text("location / { return 403; }")
        with self.assertRaises(RuntimeError):
            www.challenge_mode(snippet)

    def test_only_www_served_and_no_ports_or_secrets_mounted(self):
        with patch.object(www, "docker") as run:
            www.start("synthetic")
        args = run.call_args.args
        for flag in ("--publish", "--privileged", "--volume", "--mount", "--env-file"):
            self.assertNotIn(flag, args)
        self.assertIn("CERT_NAME=www.w2w.space", args)
        self.assertIn("VIRTUAL_HOST=www.w2w.space", args)
        self.assertIn("LETSENCRYPT_HOST=www.w2w.space", args)
        self.assertIn("HTTPS_METHOD=noredirect", args)
        self.assertIn("ACME_HTTP_CHALLENGE_LOCATION=true", args)
        self.assertIn(www.IMAGE, args)
        self.assertIn("--read-only", args)
        self.assertIn("return 308 https://w2w.space$request_uri;", www.CONFIG)
        self.assertNotIn("$host", www.CONFIG)

    def test_existing_routes_and_certificate_owners_are_refused(self):
        with patch.object(www, "docker", return_value="container"), patch.object(www, "inspect") as inspect:
            for env in ({"VIRTUAL_HOST": "w2w.space, Www.W2W.space."}, {"VIRTUAL_HOST_MULTIPORTS": "{}"},
                        {"LETSENCRYPT_HOST": www.HOST}, {"ACME_HOST": "*.w2w.space"}, {"CERT_NAME": www.HOST}):
                inspect.return_value = {"env": env}
                with self.subTest(env=env), self.assertRaises(RuntimeError):
                    www.check_owners()
            inspect.return_value = {"env": {"VIRTUAL_HOST": "w2w.space"}}
            www.check_owners()

    def test_existing_hook_is_never_overwritten(self):
        self.hook.write_bytes(b"operator")
        with patch.object(www, "preflight", return_value=self.tool), patch.object(www, "start") as start:
            with self.assertRaises(FileExistsError):
                www.install(self.args)
            start.assert_not_called()
            self.assertEqual(self.hook.read_bytes(), b"operator")

    def test_success_leaves_dedicated_hook(self):
        with patch.object(www, "preflight", return_value=self.tool), \
                patch.object(www, "start", return_value=self.container), patch.object(www, "verify") as verify:
            www.install(self.args)
            verify.assert_called_once_with(self.tool, self.container)
            self.assertEqual(self.hook.read_bytes(), www.LOCATION)

    def test_invalid_certificate_rolls_back_only_new_container(self):
        with patch.object(www, "preflight", return_value=self.tool), \
                patch.object(www, "start", return_value=self.container), \
                patch.object(www, "verify", side_effect=RuntimeError("invalid TLS")), \
                patch.object(www, "inspect", side_effect=[{"id": self.container}, {"id": "proxy"}]), \
                patch.object(www, "docker", return_value="server_name w2w.space;") as run:
            with self.assertRaisesRegex(RuntimeError, "invalid TLS"):
                www.install(self.args)
            removals = [c.args for c in run.call_args_list if c.args[0] == "rm"]
            self.assertEqual(removals, [("rm", "-f", self.container)])
            self.assertFalse(self.hook.exists())
            self.tool.verify_public.assert_called_once_with(self.args.revision)

    def test_replacement_is_preserved_on_failed_verification(self):
        with patch.object(www, "preflight", return_value=self.tool), \
                patch.object(www, "start", return_value=self.container), \
                patch.object(www, "verify", side_effect=RuntimeError("failure")), \
                patch.object(www, "inspect", return_value={"id": "b" * 64}), \
                patch.object(www, "docker") as run:
            with self.assertRaisesRegex(RuntimeError, "replaced"):
                www.install(self.args)
            run.assert_not_called()
            self.assertEqual(self.hook.read_bytes(), www.LOCATION)

    def test_invalid_host_fails_before_contacting_docker(self):
        self.args.host = "www.w2w.space"
        with patch.object(www, "Maintenance") as tool, self.assertRaises(RuntimeError):
            www.preflight(self.args)
        tool.assert_not_called()
