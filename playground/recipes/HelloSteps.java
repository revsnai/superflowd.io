package com.revsnai.superflowd.examples.hello;

import com.example.platform.sdk.Activity;
import com.example.platform.sdk.Ctx;
import com.example.platform.sdk.Field;
import com.example.platform.sdk.SdkHandlerSet;
import com.example.platform.sdk.Step;

import java.util.Arrays;
import java.util.List;

/**
 * The hello worker in Java: the same two steps as the Python one, com.example.hello.greet and .split, written with the
 * Java SDK and served by the server distribution's own step host:
 *
 *   javac -cp '/usr/lib/superflowd/lib/*' -d build $(find src -name '*.java') && cp -r src/main/resources/* build/
 *   jar cf hello-steps.jar -C build .
 *   superflowd worker --jar hello-steps.jar --listen 127.0.0.1:7701
 */
public final class HelloSteps extends SdkHandlerSet {

    @Override
    protected String namespace() {
        return "com.example.hello";
    }

    @Override
    protected List<Step<?, ?>> steps() {
        return List.of(new Greet(), new Split());
    }

    @Activity(name = "greet", description = "Says hello to someone")
    public static final class Greet implements Step<Greet.In, Greet.Out> {
        public record In(@Field(maxLength = 100, description = "who to greet") String name) {
        }

        public record Out(String greeting, String by) {
        }

        @Override
        public Out run(In in, Ctx ctx) {
            ctx.progress("greeting " + in.name());
            return new Out("Hello, " + in.name() + "!", "java");
        }
    }

    @Activity(name = "split", description = "Splits a comma-separated list of names")
    public static final class Split implements Step<Split.In, Split.Out> {
        public record In(@Field(maxLength = 1000) String text) {
        }

        public record Out(List<String> items) {
        }

        @Override
        public Out run(In in, Ctx ctx) {
            return new Out(Arrays.stream(in.text().split(",")).map(String::strip).filter(s -> !s.isEmpty()).toList());
        }
    }
}
