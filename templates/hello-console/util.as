// Plain builds merge the explicitly listed .as files into one top-level script;
// list util.as BEFORE main.as on the command line. (No import is needed for a
// default-package class, and listing it explicitly never duplicates symbols.)
package {
    public class Greeter {
        public function greet(name:String):String {
            return "Hello, " + name + "!";
        }
    }
}
