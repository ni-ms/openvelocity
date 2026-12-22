import json, pathlib, runpy, subprocess, sys, tempfile, unittest, time
from unittest.mock import patch
ROOT=pathlib.Path(__file__).resolve().parents[1]
class Access(unittest.TestCase):
    def test_chat_uses_configured_model(self):
        import io, os
        with tempfile.TemporaryDirectory() as td, patch.dict(os.environ, HOME=td, USERPROFILE=td, OV_CHAT_MODEL=""), \
                patch.object(sys, "argv", ["openvelocity", "mcp"]), patch.object(sys, "stdin", io.StringIO("")), patch.dict(sys.modules):
            sys.modules.pop("desktop", None)
            chat_model = runpy.run_path(str(ROOT / "openvelocity"))["chat_model"]
            config = pathlib.Path(td) / ".openvelocity" / "providers.json"
            config.parent.mkdir()
            config.write_text(json.dumps({"providers":{"opencode":{"model":"custom/model"}}}))
            self.assertEqual(chat_model(), "custom/model")
            os.environ["OV_CHAT_MODEL"] = "temporary/model"
            self.assertEqual(chat_model(), "temporary/model")

    def test_disabled(self):
        with tempfile.TemporaryDirectory() as td:
            import os
            data=[{"jsonrpc":"2.0","id":1,"method":"tools/list"},
                  {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"screenshot","arguments":{}}}]
            out=subprocess.check_output([sys.executable,str(ROOT/"openvelocity"),"mcp"],input="".join(json.dumps(v)+"\n" for v in data),text=True,env=dict(os.environ,HOME=td,USERPROFILE=td))
            listing,reply=map(json.loads,out.splitlines())
            names={x['name'] for x in listing['result']['tools']}
            self.assertTrue({'batch','screenshot','status'}<=names)
            self.assertNotIn('applescript',names)
            self.assertTrue(reply['result']['isError'])
            self.assertIn('off',reply['result']['content'][0]['text'])
    def test_app_names_as_apps_declare_them(self):
        import io, os
        with tempfile.TemporaryDirectory() as td, patch.dict(os.environ, HOME=td, USERPROFILE=td), patch.object(sys, 'argv', ['openvelocity', 'mcp']), \
                patch.object(sys, 'stdin', io.StringIO('')), patch.dict(sys.modules):
            sys.modules.pop('desktop', None)
            app = runpy.run_path(str(ROOT / 'openvelocity'))
            d, seen = app['d'], []
            with patch.dict(app['original'], app=lambda s, a: seen.append(a['name']) or 'ok'), patch.dict(app['call'].__globals__, guard=lambda: None):
                for name, clean in [('\u200ePager', 'Pager'), ('Yahoo!', 'Yahoo!'), ('Notes (Beta)', 'Notes (Beta)'), ('Caf\u00e9 & Bar+', 'Caf\u00e9 & Bar+'), ('\u5fae\u4fe1', '\u5fae\u4fe1')]:
                    app['call']('app', None, {'action': 'focus', 'name': name})
                    self.assertEqual(seen[-1], clean)
                count = len(seen)
                for bad in ['', '\u200e', None, 7, '-a', '\u200e-a', '/bin/sh', '../x', 'a\\b', 'a;b', 'a|b', '$(x)', 'a`b', 'a\nb', 'x' * 121]:
                    for action in ('open', 'focus', 'quit'):
                        with self.assertRaisesRegex(d.ToolError, 'not an application name', msg=repr(bad)):
                            app['call']('app', None, {'action': action, 'name': bad})
                with patch.object(d.sys, 'platform', 'linux'), self.assertRaises(d.ToolError):
                    d.app_name('Notes (Beta)', True)
                self.assertEqual(len(seen), count)

    def test_batch(self):
        import io
        with patch.object(sys,'argv',['openvelocity','mcp']),patch.object(sys,'stdin',io.StringIO('')),patch.dict(sys.modules):
            sys.modules.pop('desktop',None)
            app=runpy.run_path(str(ROOT/'openvelocity'))
            d=app['d']
            with tempfile.TemporaryDirectory() as td,patch.object(d.BE,'frontmost',side_effect=['A','B']),patch.object(d.BE,'locked',return_value=False),patch.dict(app['original'],move=lambda s,a:'ok'):
                flag=pathlib.Path(td)/'enabled'
                app['enabled'].__globals__['flag']=flag
                flag.write_text(str(time.time()+5))
                with self.assertRaisesRegex(d.ToolError,'step 2'):
                    app['batch'](None,{'app':'A','steps':[{'tool':'move'}]*2})
                flag.write_text('0')
                self.assertFalse(app['enabled']())
