// Top-level script statements are the entry point for plain builds.
// Do NOT wrap this in `function main()`: a top-level function named `main` is
// renamed by the compiler and is never called as the program entry point.

function check(cond:Boolean, label:String):void {
    if (!cond) {
        throw new Error("SELFTEST FAIL: " + label);
    }
}

// `var x;` without `:type` defaults to `int` in this compiler — use `:*` for dynamic slots.
var s:* = "dynamic-value";
s = 42;
check(typeof s == "number" && s == 42, "var s:* can change dynamic type");

var g:Greeter = new Greeter();
check(g.greet("AOT") == "Hello, AOT!", "Greeter.greet from util.as");

var nothing:* = null;
check((nothing ?? "fallback") == "fallback", "?? nullish operator is supported");

// Array.map passes (value, index, array); declaring all 3 parameters avoids #1063.
var upper:Array = ["b", "a"].map(function(v:String, i:int, arr:Array):String { return v.toUpperCase(); });
check(upper.join(",") == "B,A", "Array.map with 3-parameter callback");

for each (var item:String in upper) {
    check(item.length == 1, "for each loop over Array");
}

trace("SELFTEST OK");
System.output("SELFTEST OK\n");
