package pkg {
    import flash.display.Sprite;
    import flash.display.StageAlign;
    import flash.display.StageScaleMode;
    import flash.events.Event;
    import flash.system.System;
    import flash.text.TextField;

    // Pure AIR display-list code: runs under both adl (mxmlc) and as-aot --air-app.
    public class Main extends Sprite {
        public function Main() {
            addEventListener(Event.ADDED_TO_STAGE, onAddedToStage);
        }

        private function onAddedToStage(e:Event):void {
            removeEventListener(Event.ADDED_TO_STAGE, onAddedToStage);
            stage.scaleMode = StageScaleMode.NO_SCALE;
            stage.align = StageAlign.TOP_LEFT;

            graphics.beginFill(0x2B6CB0);
            graphics.drawRect(24, 24, 240, 96);
            graphics.endFill();

            var label:TextField = new TextField();
            label.textColor = 0xFFFFFF;
            label.text = "AOT window booted";
            label.x = 36;
            label.y = 60;
            label.width = 220;
            label.height = 32;
            addChild(label);

            // macOS adl swallows trace(); System.output reaches stdout in adl and AOT.
            System.output("BOOT OK\n");
        }
    }
}
